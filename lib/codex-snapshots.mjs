import { historyPath, restoreHistory, saveHistory } from './codex-history.mjs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isAnalyzableCodeFile, analyzeTurnCraft } from './craft-analyzer.mjs';
import { analyzeFiles } from './codex-workspace-review.mjs';
import { isPathInside } from './paths.mjs';

const snapshotBudget = 2 * 1024 * 1024;
const maxFiles = 100;

async function sources(root) {
  const canonicalRoot = await realpath(root).catch(() => root);
  const files = new Map();
  const dirs = [[root, 0]];
  let budget = snapshotBudget;
  for (let index = 0; index < Math.min(40, dirs.length); index++) {
    const [dir, depth] = dirs[index];
    if (depth && await lstat(join(dir, '.git')).catch(() => false)) continue;
    for (const entry of (await readdir(dir, { withFileTypes: true })).slice(0, 500)) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 3 && !/^(node_modules|dist|build|vendor|target|venv|__pycache__|coverage)$/i.test(entry.name)) {
        dirs.push([path, depth + 1]);
      }
      if (!entry.isFile() || !(isAnalyzableCodeFile(entry.name) || /\.(html?|css|scss|sql|json|xml|md)$/i.test(entry.name))) continue;
      if (/secret|credential|password|token|auth\.json|lock\.json|\.min\./i.test(entry.name)) continue;
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > Math.min(budget, 128 * 1024)) continue;
      const resolved = await realpath(path).catch(() => '');
      if (!resolved || !isPathInside(canonicalRoot, resolved)) continue;
      const text = await readFile(path, 'utf8').catch(() => null);
      if (text === null || text.includes('\0')) continue;
      files.set(relative(root, path), text);
      budget -= info.size;
      if (files.size >= maxFiles) return files;
    }
  }
  return files;
}

// Compare the changed span against the start of the observed turn.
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

async function initialize(root, session, state, now, dir) {
  state.path = historyPath(dir, session.id, root);
  state.turns = [];
  if (state.path) {
    try {
      const saved = await restoreHistory(state.path);
      if (saved) Object.assign(state, saved);
    } catch {
      // Preserve an unreadable or newer file instead of overwriting it.
      state.warning = '历史读取失败，原文件已保留，本次仅在内存记录';
      state.path = null;
    }
  }
  state.baseline = state.last || now;
}

function recordChanges(root, current, state, now) {
  const files = [];
  for (const path of new Set([...state.baseline.keys(), ...now.keys()])) {
    const a = state.baseline.get(path), b = now.get(path);
    if (a !== b) files.push(difference(path, a, b));
  }
  if (state.active) state.turns = state.turns.filter(t => t.turnKey !== state.active);
  if (!files.length) return;
  const savedAt = Date.now();
  // After a restart keep the previous checkpoint, even when the thread is still on the same turn.
  state.active ??= state.turns.some(t => (t.sourceKey || t.turnKey) === current.key)
    ? current.key + ':' + savedAt : current.key;
  const turn = analyzeFiles(root, files, true);
  state.turns = state.turns.slice(-11);
  state.turns.push({ ...turn, turnKey: state.active, sourceKey: current.key, turnIndex: current.index,
    savedAt, assistantSummary: '本地观察到的文件变化，可能包含手动编辑或关闭期间的变化。' });
}

export async function observeSources(root, session, state, dir) {
  const now = await sources(root);
  const current = session.turns.at(-1) || { key: 'local', index: 0 };
  if (!state.baseline) await initialize(root, session, state, now, dir);
  if (current.key !== state.key) {
    state.key = current.key;
    state.active = null;
    state.baseline = state.last || now;
  }
  // A bounded scan can omit an existing file. Only ENOENT confirms deletion.
  if (state.last) {
    let budget = snapshotBudget;
    for (const [path, text] of state.last) {
      if (!isPathInside(root, resolve(root, path))) continue;
      if (!now.has(path)) {
        const missing = await lstat(join(root, path)).then(() => false, error => error.code === 'ENOENT');
        if (missing) continue;
        now.set(path, text);
      }
      budget -= Buffer.byteLength(text);
    }
    // Reserve previous observations before accepting new or larger samples.
    let count = [...now.keys()].filter(path => state.last.has(path)).length;
    for (const [path, text] of now) {
      const previous = state.last.get(path);
      const growth = Buffer.byteLength(text) - Buffer.byteLength(previous ?? '');
      if (previous === undefined && (count >= maxFiles || growth > budget)) now.delete(path);
      else if (growth > budget) now.set(path, previous);
      else {
        budget -= growth;
        if (previous === undefined) count++;
      }
    }
  }
  const same = state.last?.size === now.size && [...now].every(([path, value]) => state.last.get(path) === value);
  if (!same) {
    recordChanges(root, current, state, now);
    state.last = now;
    state.initial = null;
    state.dirty = true;
  }
  if (state.path && state.dirty) {
    try {
      await saveHistory(state.path, now, state.turns);
      state.dirty = false;
      state.warning = '';
    } catch {
      state.warning = '历史写入失败，暂存内存，稍后重试';
    }
  }
  if (state.turns.length || !now.size) return state.turns;
  if (state.initial) return state.initial;
  const files = [...now.keys()].map(path => ({ path, action: 'snapshot' }));
  const inputs = files.map(file => ({ ...file, sourceText: now.get(file.path) }));
  const { enrichedFiles, ...staticAnalysis } = analyzeTurnCraft({ files: inputs, workspaceRoot: root, recordedOnly: true, fullFile: true });
  state.initial = [{ turnKey: 'snapshot', turnIndex: 0, files, staticAnalysis,
    assistantSummary: '当前目录有 ' + files.length + ' 个可预览文件。评分基于现有源码，后续变化从本次快照开始对比。' }];
  return state.initial;
}
