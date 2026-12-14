import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { buildLocalFallbackReview } from './ai-reviewer.mjs';
import { isPathInside } from './paths.mjs';
import { analyzeFiles, readLatestCommitMeta } from './codex-workspace-review.mjs';

export const BASELINE_LIMITS = Object.freeze({ maxFileBytes: 256 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxFiles: 500 });

function git(root, ...args) {
  return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
    cwd: root, maxBuffer: BASELINE_LIMITS.maxTotalBytes, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
}

function head(root) {
  try { return git(root, 'rev-parse', '--verify', '--quiet', 'HEAD').toString().trim(); }
  catch (error) { if (error.status === 1) return ''; throw error; }
}

function names(root, ...args) {
  return git(root, ...args).toString().split('\0').filter(Boolean);
}

function dirty(root, sha) {
  return new Set([
    ...names(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...(sha ? [sha] : []), '--'),
    ...(!sha ? names(root, 'ls-files', '--cached', '-z') : []),
    ...names(root, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);
}

function budget(previous) {
  const skipped = previous ? structuredClone(previous) : { oversize: 0, binary: 0, overBudget: 0, unreadable: 0, total: 0, paths: [] };
  return { skipped, skippedSet: new Set(skipped.paths), bytes: 0, count: 0 };
}

function reserve(state, size) {
  if (size > BASELINE_LIMITS.maxFileBytes) throw new Error('oversize');
  if (state.bytes + size > BASELINE_LIMITS.maxTotalBytes) throw new Error('overBudget');
  state.bytes += size;
}

function decode(buffer) {
  if (buffer.includes(0) || !Buffer.from(buffer.toString()).equals(buffer)) throw new Error('binary');
  return buffer.toString();
}

function disk(root, name, state) {
  const path = resolve(root, name);
  if (!isPathInside(root, path)) throw new Error('unreadable');
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || !isPathInside(root, realpathSync(path))) throw new Error('unreadable');
  reserve(state, stat.size);
  const buffer = readFileSync(path);
  if (buffer.length !== stat.size) throw new Error('unreadable');
  return decode(buffer);
}

function blob(root, sha, name, state) {
  if (!sha) return null;
  const row = git(root, 'ls-tree', '-lz', sha, '--', name).toString();
  if (!row) return null;
  const match = row.match(/^100[0-7]{3} blob ([a-f0-9]+)\s+(\d+)\t/);
  if (!match) throw new Error('unreadable');
  reserve(state, Number(match[2]));
  return decode(git(root, 'cat-file', 'blob', match[1]));
}

function visit(names, state, read) {
  for (const name of names) {
    if (state.skippedSet.has(name)) continue;
    try {
      if (state.count >= BASELINE_LIMITS.maxFiles) throw new Error('overBudget');
      read(name);
      state.count++;
    } catch (error) {
      const kind = ['oversize', 'overBudget', 'binary'].includes(error.message) ? error.message : 'unreadable';
      state.skipped[kind]++;
      state.skipped.total++;
      state.skipped.paths.push(name);
      state.skippedSet.add(name);
    }
  }
}

export function captureWorkspaceBaseline(workspace) {
  const cwd = typeof workspace === 'string' ? workspace : workspace.workspaceRoot || workspace.root || workspace.cwd;
  if (!cwd) throw new TypeError('缺少工作区目录');
  const root = realpathSync(git(cwd, 'rev-parse', '--show-toplevel').toString().trimEnd());
  const headSha = head(root);
  const dirtyFiles = new Map();
  const state = budget();
  visit(dirty(root, headSha), state, name => dirtyFiles.set(name, disk(root, name, state)));
  return { root, headSha, capturedAt: new Date().toISOString(), dirtyFiles, skipped: state.skipped, skippedSet: state.skippedSet };
}

function hunk(before, after) {
  const split = text => text ? text.match(/[^\n]*\n|[^\n]+$/g) : [];
  const a = split(before), b = split(after);
  let start = 0, endA = a.length, endB = b.length;
  while (start < Math.min(endA, endB) && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const removedLines = endA - start, addedLines = endB - start;
  const header = `@@ -${start + Number(removedLines > 0)},${removedLines} +${start + Number(addedLines > 0)},${addedLines} @@\n`;
  const render = (lines, sign) => lines.map(line => sign + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');
  return { addedLines, removedLines, diffText: header + render(a.slice(start, endA), '-') + render(b.slice(start, endB), '+') };
}

export async function loadBaselineDiffReview(baseline, previousEtag) {
  const { root, headSha, dirtyFiles, capturedAt } = baseline;
  const current = head(root);
  const candidates = new Set([...dirtyFiles.keys(), ...dirty(root, current)]);
  if (headSha !== current) {
    const moved = headSha && current
      ? names(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', headSha, current, '--')
      : names(root, 'ls-tree', '-r', '--name-only', '-z', current || headSha);
    for (const name of moved) candidates.add(name);
  }
  const state = budget(baseline.skipped);
  const blobPaths = headSha
    ? [...candidates].filter(name => !dirtyFiles.has(name) && !state.skippedSet.has(name)).slice(0, BASELINE_LIMITS.maxFiles)
    : [];
  const crlfPaths = new Set();
  for (let i = 0; i < blobPaths.length; i += 100) {
    for (const entry of names(root, 'ls-files', '--eol', '-z', '--', ...blobPaths.slice(i, i + 100))) {
      if (/^i\/lf\s+w\/crlf\s/.test(entry)) crlfPaths.add(entry.slice(entry.indexOf('\t') + 1));
    }
  }
  const files = [];
  visit(candidates, state, name => {
    const before = dirtyFiles.has(name) ? dirtyFiles.get(name) : blob(root, headSha, name, state);
    let after = disk(root, name, state);
    if (before !== null && after !== null && crlfPaths.has(name) && !before.includes('\r\n')) {
      after = after.replaceAll('\r\n', '\n');
    }
    if (before === after) return;
    files.push({ path: name, relPath: name, action: before === null ? 'create' : after === null ? 'delete' : 'edit',
      sourceText: after, ...hunk(before, after) });
  });
  const publicSkipped = { ...state.skipped, paths: state.skipped.paths.slice(0, 20) };
  const baselineMeta = { capturedAt, headSha, dirtyCount: dirtyFiles.size, skipped: publicSkipped };
  const conversationId = createHash('sha1').update(root).digest('hex');
  const meta = current ? await readLatestCommitMeta(root) : null;
  const { parents: _parents, ...publicCommit } = meta || {};
  const latestCommit = meta ? publicCommit : null;
  const etag = createHash('sha1').update(JSON.stringify([root, current, baselineMeta, files])).digest('hex');
  const identity = { conversationId, isGitRepo: true, workspaceRoot: root, reviewMode: 'since-baseline', latestCommit, baselineMeta, etag };
  if (etag === previousEtag) return { ...identity, unchanged: true };
  const skippedNote = state.skipped.total ? `，另有 ${state.skipped.total} 个文件因超限/二进制/不可读未纳入对比` : '';
  const context = `自手动基线以来 · 检出 ${files.length} 个变更文件${skippedNote}`;
  if (!files.length) {
    return { ...identity, context, turns: [], emptyMessage: `自记录基线以来暂无新的文件改动${skippedNote}。` };
  }
  const shown = files.slice(0, 100);
  const totalChanged = files.length + state.skipped.total;
  const turn = { ...analyzeFiles(root, shown, true, totalChanged), turnKey: 'since-baseline', turnIndex: 1, assistantSummary: context };
  const fallbackReview = buildLocalFallbackReview(turn);
  fallbackReview.headline = `${basename(root)} · 自基线以来改动`;
  return { ...identity, context, turns: [{ ...turn, fallbackReview }], latestTurnKey: turn.turnKey, latestEditedTurnKey: turn.turnKey };
}
