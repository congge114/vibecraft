import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isAnalyzableCodeFile, analyzeTurnCraft } from './craft-analyzer.mjs';
import { analyzeFiles } from './codex-workspace-review.mjs';
import { isPathInside } from './paths.mjs';

async function sources(root) {
  const files = new Map();
  const dirs = [[root, 0]];
  let budget = 2 * 1024 * 1024;
  for (let index = 0; index < Math.min(40, dirs.length); index++) {
    const [dir, depth] = dirs[index];
    if (depth && await lstat(join(dir, '.git')).catch(() => false)) continue;
    for (const entry of (await readdir(dir, { withFileTypes: true }).catch(() => [])).slice(0, 500)) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 3 && !/^(node_modules|dist|build|vendor|target|venv|__pycache__|coverage)$/i.test(entry.name)) {
        dirs.push([path, depth + 1]);
      }
      if (!entry.isFile() || !(isAnalyzableCodeFile(entry.name) || /\.(html?|css|scss|sql|json|xml|md)$/i.test(entry.name))) continue;
      if (/secret|credential|password|token|auth\.json|lock\.json|\.min\./i.test(entry.name)) continue;
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > Math.min(budget, 128 * 1024)) continue;
      if (!isPathInside(root, await realpath(path).catch(() => root))) continue;
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text === null || text.includes('\0')) continue;
      files.set(relative(root, path), text);
      budget -= info.size;
      if (files.size >= 100) return files;
    }
  }
  return files;
}

// Compare the changed span only. Keep source snapshots in memory, never on disk.
function difference(path, oldText, newText) {
  const lines = text => text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const before = lines(oldText), after = lines(newText);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let a = before.length, b = after.length;
  while (a > start && b > start && before[a-1] === after[b-1]) { a--; b--; }
  const removed = before.slice(start, a), added = after.slice(start, b);
  const header = '@@ -' + (start + Number(!!removed.length)) + ',' + removed.length
    + ' +' + (start + Number(!!added.length)) + ',' + added.length + ' @@';
  return { path, relPath: path, action: oldText === undefined ? 'create' : newText === undefined ? 'delete' : 'edit',
    diffText: [header, ...removed.map(l => '-' + l), ...added.map(l => '+' + l)].join('\n'),
    addedLines: added.length, removedLines: removed.length };
}

export async function observeSources(root, session, state) {
  const now = await sources(root);
  const current = session.turns.at(-1);
  if (!state.baseline) {
    state.baseline = now;
    state.turns = [];
  }
  if (current && current.key !== state.key) {
    state.key = current.key;
    state.baseline = state.last || now;
  }
  const same = state.last?.size === now.size && [...now].every(([path, value]) => state.last.get(path) === value);
  state.last = now;
  if (same && !state.turns.length && state.initial) return state.initial;
  if (!same) state.initial = null;
  if (current) {
    const files = [];
    for (const path of new Set([...state.baseline.keys(), ...now.keys()])) {
      const a = state.baseline.get(path), b = now.get(path);
      if (a !== b) files.push(difference(path, a, b));
    }
    state.turns = state.turns.filter(t => t.turnKey !== current.key).slice(-10);
    if (files.length) state.turns.push({ ...analyzeFiles(root, files, true), turnKey: current.key,
      turnIndex: current.index, assistantSummary: '本地观察到的文件变化，可能包含手动编辑。' });
  }
  if (state.turns.length || !now.size) return state.turns;
  const files = [...now.keys()].map(path => ({ path, action: 'snapshot' }));
  const inputs = files.map(file => ({ ...file, snippets: [now.get(file.path)] }));
  const { enrichedFiles, ...staticAnalysis } = analyzeTurnCraft({ files: inputs, workspaceRoot: root, recordedOnly: true });
  state.initial = [{ turnKey: 'snapshot', turnIndex: 0, files, staticAnalysis,
    assistantSummary: '当前目录有 ' + files.length + ' 个可预览文件。评分基于现有源码，后续变化从本次快照开始对比。' }];
  return state.initial;
}
