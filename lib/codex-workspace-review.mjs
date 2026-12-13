import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { buildLocalFallbackReview } from './ai-reviewer.mjs';
import { analyzeTurnCraft, isAnalyzableCodeFile } from './craft-analyzer.mjs';
import { isPathInside } from './paths.mjs';

const run = promisify(execFile);
const patchFlags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
const maxFiles = 100;
const maxPreviewLines = 140;

export async function git(cwd, args, maxBuffer = 4 * 1024 * 1024) {
  const { stdout } = await run('git', ['--literal-pathspecs', ...args], { cwd, maxBuffer, timeout: 5000, windowsHide: true });
  return stdout;
}

async function untrackedPreview(root, path) {
  const file = join(root, path);
  try {
    const resolved = await realpath(file);
    if (!isPathInside(root, resolved)) return { addedLines: 0, diffPreview: '', diffText: '' };
    const info = await lstat(file);
    if (!info.isFile() || info.size > 256 * 1024) return { addedLines: 0, diffPreview: '', diffText: '' };
    const text = await readFile(file, 'utf8');
    if (text.includes('\0')) return { addedLines: 0, diffPreview: '', diffText: '' };
    const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    const header = `@@ -0,0 +1,${lines.length} @@`;
    const diffText = lines.length ? [header, ...lines.map(line => `+${line}`)].join('\n') : '';
    const diffPreview = lines.length ? [header, ...lines.slice(0, maxPreviewLines).map(line => `+${line}`)].join('\n') : '';
    return { addedLines: lines.length, diffPreview, diffText };
  } catch {
    return { addedLines: 0, diffPreview: '', diffText: '' };
  }
}

export async function readLatestCommitMeta(root) {
  const line = await git(root, ['log', '-1', '--format=%H%x00%h%x00%P%x00%s', 'HEAD']).catch(() => '');
  if (!line) return null;
  const [sha, shortSha, parentList, subject] = line.trimEnd().split('\0');
  const parents = parentList.split(' ').filter(Boolean);
  return { sha, shortSha, subject, parents, isInitial: !parents.length, isMerge: parents.length > 1 };
}

export async function loadCodexWorkspaceReview(workspace, previousEtag, options = {}) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('请提供当前项目的绝对路径。');
  let root;
  try { root = await realpath((await git(workspace, ['rev-parse', '--show-toplevel'])).trimEnd()); }
  catch { throw new Error('当前项目需要是一个本地 Git 工作区。'); }
  const recent = options.mode === 'recent-commit';
  const reviewMode = recent ? 'recent-commit' : 'working';
  const meta = await readLatestCommitMeta(root);
  const { parents, ...publicMeta } = meta || {};
  const latestCommit = meta ? publicMeta : null;
  const conversationId = createHash('sha1').update(root).digest('hex');
  const identity = { conversationId, workspaceRoot: root, reviewMode, latestCommit };
  if (recent && !meta) {
    const etag = createHash('sha1').update('recent-commit:none').digest('hex');
    if (previousEtag === etag) return { ...identity, etag, unchanged: true };
    return { ...identity, etag, turns: [], emptyMessage: '当前仓库还没有任何提交记录。' };
  }
  let emptyTreeHash;
  if (!meta || (recent && meta.isInitial)) {
    const format = (await git(root, ['rev-parse', '--show-object-format'])).trim();
    emptyTreeHash = createHash(format).update('tree 0\0').digest('hex');
  }
  const base = recent ? [parents[0] || emptyTreeHash, meta.sha] : [meta?.sha || emptyTreeHash];
  const [tracked, untracked] = await Promise.all([
    git(root, ['diff', ...patchFlags, '--numstat', '-z', ...base]),
    recent ? '' : git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const rows = tracked.split('\0').filter(Boolean).map(entry => {
    const [, added, removed, path] = entry.match(/^([^\t]+)\t([^\t]+)\t([\s\S]+)$/) || [];
    return path && { path, addedLines: Number(added) || 0, removedLines: Number(removed) || 0, action: 'edit' };
  }).filter(Boolean);
  for (const path of untracked.split('\0').filter(Boolean)) rows.push({ path, action: 'create', removedLines: 0 });

  const files = [];
  for (let i = 0; i < Math.min(rows.length, maxFiles); i += 8) {
    files.push(...await Promise.all(rows.slice(i, Math.min(i + 8, maxFiles)).map(async (file) => {
      if (file.action === 'create') {
        const preview = await untrackedPreview(root, file.path);
        return { ...file, relPath: file.path, ...preview };
      }
      const fullDiff = await git(root, ['diff', ...patchFlags, '--unified=3', ...base, '--', file.path], 512 * 1024).catch(() => '');
      const deleted = /^deleted file mode /m.test(fullDiff);
      const created = !deleted && /^new file mode /m.test(fullDiff);
      const snapshot = {};
      if (recent && !deleted && isAnalyzableCodeFile(file.path)) {
        const limit = 256 * 1024;
        const blob = await git(root, ['show', meta.sha + ':' + file.path], limit + 4096).catch(() => null);
        snapshot.sourceText = blob !== null && Buffer.byteLength(blob) <= limit && !blob.includes('\0') ? blob : null;
      }
      return {
        ...file, ...snapshot,
        relPath: file.path,
        action: deleted ? 'delete' : created ? 'create' : file.action,
        diffText: fullDiff,
        diffPreview: fullDiff.split('\n').slice(0, maxPreviewLines).join('\n'),
      };
    })));
  }
  const etag = createHash('sha1').update(JSON.stringify([reviewMode, latestCommit?.sha || '', rows, files])).digest('hex');
  identity.etag = etag;
  if (previousEtag === etag) return { ...identity, unchanged: true };
  if (!files.length) return { ...identity, turns: [] };
  const turn = analyzeFiles(root, files, recent, rows.length);
  if (recent) {
    turn.turnKey = 'recent-commit';
    turn.commitMeta = latestCommit;
    const note = meta.isMerge ? '合并提交，相对第一父提交对比' : meta.isInitial ? '仓库首次提交' : '';
    turn.assistantSummary = [meta.shortSha + ' ' + meta.subject, note].filter(Boolean).join(' · ');
  }
  const fallbackReview = buildLocalFallbackReview(turn);
  fallbackReview.headline = recent ? turn.assistantSummary : `${basename(root)} · ${fallbackReview.headline}`;
  return { ...identity, turns: [{ ...turn, fallbackReview }], latestTurnKey: turn.turnKey, latestEditedTurnKey: turn.turnKey };
}

function previewDiff(diff) {
  const lines = String(diff || '').split('\n', maxPreviewLines).join('\n');
  const bytes = Buffer.from(lines);
  return bytes.length <= 16384 ? lines : new TextDecoder().decode(bytes.subarray(0, 16384), { stream: true });
}

export function analyzeFiles(root, files, recordedOnly = false, totalFilesHint) {
  const { enrichedFiles, ...staticAnalysis } = analyzeTurnCraft({ files, workspaceRoot: root, preferRecordedDiff: true, recordedOnly, totalFilesHint });
  const previewFiles = enrichedFiles.map(({ diffText: _full, sourceText: _source, ...rest }) => ({
    ...rest,
    diffPreview: previewDiff(rest.diffPreview),
  }));
  const turn = {
    turnKey: 'workspace', turnIndex: 1, files: previewFiles, staticAnalysis, coverage: staticAnalysis.coverage,
    totalAdded: files.reduce((sum, file) => sum + (file.addedLines || 0), 0),
    totalRemoved: files.reduce((sum, file) => sum + (file.removedLines || 0), 0),
  };
  return turn;
}
