import { createHash } from 'node:crypto';
import { evaluateCrossTurnRecheck } from './turn-recheck.mjs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, parse } from 'node:path';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { isPathInside } from './paths.mjs';
import { git, analyzeFiles, loadCodexWorkspaceReview, readLatestCommitMeta } from './codex-workspace-review.mjs';
import { observeSources } from './codex-snapshots.mjs';

const sessionRoot = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
const entries = dir => readdir(dir, { withFileTypes: true }).catch(() => []);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Only open the rollout for the exact local thread. Titles are not unique.
async function findRollout(dir, id, depth = 0) {
  for (const entry of (await entries(dir)).reverse()) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('-' + id + '.jsonl')) return path;
    if (depth < 3 && entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) {
      const match = await findRollout(path, id, depth + 1);
      if (match) return match;
    }
  }
}

async function readRollout(path, id) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    async function chunk(start, count) {
      const data = Buffer.alloc(count);
      const { bytesRead } = await handle.read(data, 0, count, start);
      return data.toString('utf8', 0, bytesRead);
    }
    const start = Math.max(0, size - 16 * 1024 * 1024);
    const text = await chunk(start, size - start);
    const header = start ? await chunk(0, 1024 * 1024) : text;
    const meta = JSON.parse(header.split('\n', 1)[0]);
    if (meta.type !== 'session_meta' || meta.payload.id !== id) return;
    let cwd = meta.payload.cwd;
    const turns = new Map();
    let current;
    for (const line of text.split('\n').slice(start ? 1 : 0)) {
      if (!line || line.length > 2 * 1024 * 1024) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const v = row.payload;
      if (!v || (v.thread_id && v.thread_id !== id)) continue;
      if (row.type === 'turn_context' && v.cwd) cwd = v.cwd;
      if (row.type !== 'event_msg' && row.type !== 'turn_context') continue;
      const key = v.turn_id || current;
      if (!key) continue;
      current = key;
      if (!turns.has(key)) turns.set(key, { key, index: turns.size + 1, patches: [], commits: [] });
      const turn = turns.get(key);
      const item = v.type === 'item_completed' ? v.item : v;
      if (!item) continue;
      if (v.type === 'task_complete') turn.summary = v.last_agent_message?.slice(0, 240);
      if (item.type === 'FileChange' && item.status === 'completed' && Array.isArray(item.changes)) {
        turn.patches.push(...item.changes.slice(0, 50));
      } else if (item.type === 'patch_apply_end' && item.success) {
        for (const [path, change] of Object.entries(item.changes || {})) {
          turn.patches.push({ path, kind: change.type, diff: change.unified_diff ?? change.content });
        }
      } else if (['CommandExecution', 'exec_command_end'].includes(item.type) && item.exit_code === 0
          && /\bgit\b[^\n]*\bcommit\b/.test([item.command].flat().join(' '))) {
        for (const m of (item.aggregated_output || '').matchAll(/^\[[^\]\n]{1,160} ([a-f0-9]{7,40})\] /gm)) {
          if (!turn.commits.includes(m[1])) turn.commits.push(m[1]);
        }
      }
    }
    return { id, cwd, turns: [...turns.values()], current };
  } finally { await handle.close(); }
}

export async function identifySession(id, state, dir = sessionRoot) {
  if (!uuid.test(id)) return;
  if (state.id !== id) { state.retry = 0; state.id = id; state.path = null; state.session = null; }
  if (!state.path) {
    if (state.retry > Date.now()) return;
    state.path = await findRollout(dir, id);
    state.retry = Date.now() + 15000;
  }
  if (!state.path) return;
  const info = await stat(state.path);
  if (state.session && state.stamp === info.mtimeMs) return state.session;
  const session = await readRollout(state.path, id);
  if (!session || !isAbsolute(session.cwd || '')) return;
  const cwd = await realpath(session.cwd);
  if (cwd === parse(cwd).root || cwd === homedir() || !(await stat(cwd)).isDirectory()) return;
  state.stamp = info.mtimeMs;
  state.session = { ...session, cwd, rawCwd: session.cwd };
  return state.session;
}

async function repository(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => '');
  if (top) {
    const root = await realpath(top.trimEnd());
    if (root !== parse(root).root && root !== homedir()) return root;
  }
  // Desktop scratch threads often put the checkout in work/<project>.
  const roots = [];
  const realCwd = await realpath(cwd).catch(() => cwd);
  for (const parent of [realCwd, join(realCwd, 'work')]) {
    if (parent !== realCwd && await realpath(parent).catch(() => '') !== parent) continue;
    for (const e of (await entries(parent)).slice(0, 100)) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const path = join(parent, e.name);
      if (await stat(join(path, '.git')).catch(() => false)) roots.push(path);
    }
  }
  if (roots.length === 1) return roots[0];
}

function changedFile(path, diffText, action) {
  return { path, relPath: path, action, diffText,
    addedLines: (diffText.match(/^\+/gm) || []).length,
    removedLines: (diffText.match(/^-/gm) || []).length };
}

async function commitFiles(root, hash, base) {
  const command = base ? ['diff'] : ['show', '--format='];
  const diff = await git(root, ['-c', 'core.quotePath=false', ...command, '--no-ext-diff',
    '--no-textconv', '--no-renames', '--unified=3', ...(base ? [base] : []), hash, '--'])
    .catch(() => base ? null : '');
  if (diff === null) return null;
  const files = [];
  for (const block of diff.split(/^diff --git /m)) {
    const path = block.match(/^(?:\+\+\+ b\/|--- a\/)([^\n\t]+)/m)?.[1];
    const hunk = block.indexOf('@@ -');
    if (!path || hunk < 0 || !isPathInside(root, resolve(root, path))) continue;
    files.push(changedFile(path, block.slice(hunk), block.includes('new file mode') ? 'create' : block.includes('deleted file mode') ? 'delete' : 'edit'));
  }
  return files;
}

// Only collapse commits when every first-parent step belongs to the turn.
async function netCommitFiles(repo, hashes) {
  const log = await git(repo, ['log', '--first-parent', '--format=%H %P', '-n', String(hashes.length), hashes.at(-1), '--']).catch(() => '');
  const rows = log.trim().split('\n').reverse().map(row => row.split(' '));
  if (rows.length !== hashes.length || !rows.every(([sha], i) => sha.startsWith(hashes[i]))) return null;
  const [first, parent] = rows[0];
  const base = parent || createHash(first.length === 64 ? 'sha256' : 'sha1').update('tree 0\0').digest('hex');
  return commitFiles(repo, hashes.at(-1), base);
}

function mergeChange(files, file, origin) {
  const previous = files.get(file.path);
  if (!previous || (!origin.startsWith('patch:') && previous.origins.every(o => o.startsWith('patch:')))) {
    files.set(file.path, { ...file, origins: [origin] });
    return;
  }
  if (previous.diffText.trim() === file.diffText.trim()) return;
  const action = file.action === 'delete' ? 'delete' : previous.action === 'create' ? 'create' : 'edit';
  const diff = previous.diffText.replace(/\n$/, '') + '\n' + file.diffText;
  files.set(file.path, { ...changedFile(file.path, diff, action), origins: [...previous.origins, origin] });
}

function recordedFiles(turn, root, cwd, rawCwd) {
  const files = new Map();
  for (const [index, change] of turn.patches.entries()) {
    if (!change.path || typeof change.diff !== 'string') continue;
    let abs = resolve(cwd, change.path);
    if (!isPathInside(root, abs) && rawCwd && rawCwd !== cwd) {
      const rawPath = resolve(rawCwd, change.path);
      if (isPathInside(rawCwd, rawPath)) abs = resolve(root, relative(rawCwd, rawPath));
    }
    if (!isPathInside(root, abs)) continue;
    const path = relative(root, abs).replaceAll('\\', '/');
    const kind = change.kind?.type || change.kind;
    let diff = change.diff;
    if (['add','delete'].includes(kind) && !diff.startsWith('@@')) {
      const lines = diff.replace(/\n$/, '').split('\n');
      const add = kind === 'add';
      diff = (add ? '@@ -0,0 +1,' : '@@ -1,') + lines.length + (add ? ' @@\n' : ' +0,0 @@\n')
        + lines.map(l => (add ? '+' : '-') + l).join('\n');
    }
    if (diff) mergeChange(files, changedFile(path, diff, kind === 'add' ? 'create' : kind), 'patch:' + (index + 1));
  }
  return files;
}

async function history(session, root, repo, state) {
  const turns = [];
  for (const t of session.turns.filter(t => t.patches.length || t.commits.length).slice(-12)) {
    const files = recordedFiles(t, root, session.cwd, session.rawCwd);
    const commits = [];
    if (repo && t.commits.length) {
      state.commits ??= new Map();
      const hashes = t.commits.slice(-6);
      const key = hashes.join(':');
      if (hashes.length > 1 && !state.commits.has(key)) state.commits.set(key, await netCommitFiles(repo, hashes));
      const net = hashes.length > 1 ? state.commits.get(key) : null;
      if (net) {
        commits.push(...hashes);
        for (const file of net) mergeChange(files, file, key);
      } else {
        for (const hash of hashes) {
          if (!state.commits.has(hash)) state.commits.set(hash, await commitFiles(repo, hash));
          const committed = state.commits.get(hash);
          if (committed.length) commits.push(hash);
          for (const file of committed) mergeChange(files, file, hash);
        }
      }
    }
    if (!files.size) continue;
    const combined = [...files.values()].some(file => file.origins.length > 1);
    const label = (commits.length ? '已提交 ' + commits.join('、') : '会话补丁')
      + (combined ? ' · 分段统计，行号对应各次改动' : '');
    turns.push({ ...analyzeFiles(root, [...files.values()].slice(0, 40), true), turnKey: t.key, turnIndex: t.index,
      assistantSummary: label + (t.summary ? ' · ' + t.summary : '') });
  }
  return turns;
}

export async function sessionTimeline(session, state, historyDir) {
  const repo = await repository(session.cwd);
  const root = repo || session.cwd;
  if (root !== state.root || state.threadId !== session.id) {
    state.threadId = session.id;
    state.root = root;
    state.commits = new Map();
    state.snapshots = {};
    state.lastSession = null;
    state.workspace = null;
    state.recent = null;
  }
  if (state.lastSession !== session) {
    const signature = JSON.stringify(session.turns.filter(t => t.patches.length || t.commits.length).slice(-12));
    if (!state.lastSession || signature !== state.signature) state.history = await history(session, root, repo, state);
    state.signature = signature;
    state.lastSession = session;
  }
  let turns = [...state.history];
  if (repo) {
    const live = await loadCodexWorkspaceReview(repo, state.workspace?.etag);
    if (!live.unchanged) state.workspace = live;
    turns.push(...state.workspace.turns);
    // A clean checkout may have been committed outside Codex. Never attribute HEAD to this thread.
    if (!turns.length) {
      const hash = (await git(repo, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
      if (hash && hash !== state.recent?.hash) {
        const files = await commitFiles(repo, hash);
        const turn = files.length ? { ...analyzeFiles(repo, files.slice(0, 40), true), turnKey: 'recent',
          assistantSummary: '仓库最近提交 ' + hash.slice(0, 8) + '，无法确认是否来自当前会话。' } : null;
        state.recent = { hash, turn };
      }
      if (hash && state.recent?.turn) turns.push(state.recent.turn);
    }
  } else {
    const observed = await observeSources(root, session, state.snapshots, historyDir);
    for (const record of observed) {
      if (record.turnKey === 'snapshot' && turns.length) continue;
      // A recorded patch can coexist with later manual changes in the same turn.
      turns.push(turns.some(t => t.turnKey === record.turnKey)
        ? { ...record, turnKey: 'observed:' + record.turnKey } : record);
    }
    turns.sort((a,b) => a.turnIndex - b.turnIndex);
  }
  let prevEdited;
  turns = turns.map(turn => {
    if (!turn.files?.length) return turn;
    const previous = prevEdited;
    prevEdited = turn;
    return previous ? { ...turn, recheck: evaluateCrossTurnRecheck(previous, turn,
      { workspaceRoot: root, isLive: turn.turnKey === 'workspace' }) } : turn;
  });
  const latest = turns.at(-1);
  const storage = state.snapshots.warning || (state.snapshots.path ? '历史已保存至本机' : '');
  const meta = state.workspace?.latestCommit ?? (repo ? await readLatestCommitMeta(repo) : null);
  const { parents, ...latestCommit } = meta || {};
  return { isGitRepo: Boolean(repo), latestCommit: meta ? latestCommit : null,
    workspaceRoot: root, turns: turns.slice(-12), latestEditedTurnKey: latest?.turnKey,
    context: (repo ? 'Git 项目 · ' : '本地目录 · ') + basename(root) + (storage ? ' · ' + storage : '') };
}
