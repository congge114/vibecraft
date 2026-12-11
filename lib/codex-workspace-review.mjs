import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { buildLocalFallbackReview } from './ai-reviewer.mjs';
import { analyzeTurnCraft, isAnalyzableCodeFile } from './craft-analyzer.mjs';

const run = promisify(execFile);
const patchFlags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
const maxFiles = 100;
const maxPreviewLines = 140;

async function git(cwd, args, maxBuffer = 4 * 1024 * 1024) {
  const { stdout } = await run('git', ['--literal-pathspecs', ...args], { cwd, maxBuffer, timeout: 5000, windowsHide: true });
  return stdout;
}

async function untrackedPreview(root, path) {
  if (!isAnalyzableCodeFile(path)) return { addedLines: 0, diffPreview: '' };
  const file = join(root, path);
  try {
    const resolved = await realpath(file);
    const local = relative(root, resolved);
    if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) return { addedLines: 0, diffPreview: '' };
    const info = await lstat(file);
    if (!info.isFile() || info.size > 256 * 1024) return { addedLines: 0, diffPreview: '' };
    const text = await readFile(file, 'utf8');
    if (text.includes('\0')) return { addedLines: 0, diffPreview: '' };
    const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    return { addedLines: lines.length, diffPreview: lines.length ? [
      `@@ -0,0 +1,${lines.length} @@`, ...lines.slice(0, maxPreviewLines).map(line => `+${line}`),
    ].join('\n') : '' };
  } catch {
    return { addedLines: 0, diffPreview: '' };
  }
}

export async function loadCodexWorkspaceReview(workspace, previousEtag) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('请提供当前项目的绝对路径。');
  let root;
  try { root = await realpath((await git(workspace, ['rev-parse', '--show-toplevel'])).trimEnd()); }
  catch { throw new Error('当前项目需要是一个本地 Git 工作区。'); }
  const hasHead = await git(root, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
  const objectFormat = hasHead ? '' : (await git(root, ['rev-parse', '--show-object-format'])).trim();
  const base = [hasHead ? 'HEAD' : createHash(objectFormat).update('tree 0\0').digest('hex')];
  const [tracked, untracked] = await Promise.all([
    git(root, ['diff', ...patchFlags, '--numstat', '-z', ...base]),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const rows = tracked.split('\0').filter(Boolean).map(entry => {
    const [, added, removed, path] = entry.match(/^([^\t]+)\t([^\t]+)\t([\s\S]+)$/) || [];
    return path && { path, addedLines: Number(added) || 0, removedLines: Number(removed) || 0, action: 'edit' };
  }).filter(Boolean);
  for (const path of untracked.split('\0').filter(Boolean)) rows.push({ path, action: 'create', removedLines: 0 });

  const files = [];
  for (let i = 0; i < Math.min(rows.length, maxFiles); i += 8) {
    files.push(...await Promise.all(rows.slice(i, Math.min(i + 8, maxFiles)).map(async (file) => {
      const preview = file.action === 'create'
        ? await untrackedPreview(root, file.path)
        : { diffPreview: await git(root, ['diff', ...patchFlags, '--unified=3', ...base, '--', file.path], 512 * 1024)
          .then(text => text.split('\n').slice(0, maxPreviewLines).join('\n'), () => '') };
      return { ...file, relPath: file.path, ...preview };
    })));
  }
  const conversationId = createHash('sha1').update(root).digest('hex');
  const etag = createHash('sha1').update(JSON.stringify([rows.length, files])).digest('hex');
  const identity = { conversationId, workspaceRoot: root, etag };
  if (previousEtag === etag) return { ...identity, unchanged: true };
  if (!files.length) return { ...identity, turns: [] };
  const staticAnalysis = analyzeTurnCraft({ files, workspaceRoot: root, preferRecordedDiff: true });
  const turn = {
    turnKey: 'workspace', turnIndex: 1, files: staticAnalysis.enrichedFiles || files, staticAnalysis,
    totalAdded: files.reduce((sum, file) => sum + (file.addedLines || 0), 0),
    totalRemoved: files.reduce((sum, file) => sum + (file.removedLines || 0), 0),
  };
  const fallbackReview = buildLocalFallbackReview(turn);
  fallbackReview.headline = `${basename(root)} · ${fallbackReview.headline}`;
  if (rows.length > files.length) fallbackReview.summary += ` 总览展示前 ${files.length} 个文件，共 ${rows.length} 个文件有改动。`;
  return { ...identity, turns: [{ ...turn, fallbackReview }], latestTurnKey: turn.turnKey, latestEditedTurnKey: turn.turnKey };
}
