import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { identifySession, sessionTimeline } from '../lib/codex-session.mjs';
import { resolveCodexHome, readCodexProjects, groupProjectsByName } from '../lib/codex-projects.mjs';
import { cancelCodexAudit, runCodexAuditIntoState } from './codex-workspace-audit.mjs';
import { windowsTransport } from './codex-windows.mjs';
import { buildOverviewPayload, refreshAuditStaleness, auditView } from './overview.mjs';
import { syncOverview, codexContextExpression } from './overview-card.js';
import { createOverviewUpdater } from './overview-updates.mjs';

const windows = process.platform === 'win32';
const home = resolveCodexHome();
const updater = createOverviewUpdater({ target: join(home, 'runtime'), mode: 'codex-runtime' });
let projectsStamp;
let roots = new Map();
const states = new Map();
const cdpCache = new Map();
const registerScript = fileURLToPath(new URL('./codex-project.mjs', import.meta.url));
const registerCommand = `node ${JSON.stringify(registerScript)} add "<项目绝对路径>"`;

function reloadProjects() {
  const { exists, mtimeMs, paths } = readCodexProjects(home);
  const stamp = exists ? mtimeMs : null;
  if (stamp === projectsStamp) return;
  roots = groupProjectsByName(paths);
  projectsStamp = stamp;
  for (const state of states.values()) state.refreshAt = 0;
}

async function refresh(state, threadId, candidates) {
  const session = await identifySession(threadId, state.lookup).catch(() => null);
  let timeline;
  if (session) timeline = await sessionTimeline(session, state.tracker, join(home, 'history'));
  if (!timeline?.workspaceRoot && candidates.length > 1 && !candidates.includes(state.disambiguatedRoot)) {
    return { turns: [], duplicateProjects: candidates, emptyMessage: '请选择本会话对应的项目目录。' };
  }
  const root = timeline?.workspaceRoot || (candidates.length === 1 ? candidates[0] : state.disambiguatedRoot);
  if (!root) return { turns: [] };
  if (root !== state.timeline?.workspaceRoot) {
    state.reviewMode = 'working';
    state.commitTimeline = null;
  }
  if (timeline && state.reviewMode === 'working') {
    if (!timeline.latestCommit) {
      const git = await loadCodexWorkspaceReview(root, '', { mode: 'working' }).catch(() => null);
      if (git) timeline.latestCommit = git.latestCommit;
    }
    return timeline;
  }
  if (state.reviewMode === 'recent-commit') {
    const commit = await loadCodexWorkspaceReview(root, state.commitTimeline?.etag, { mode: 'recent-commit' });
    if (!commit.unchanged) state.commitTimeline = commit;
    return { ...state.commitTimeline, context: timeline?.context || '已登记项目 · ' + basename(root) };
  }
  return { ...await loadCodexWorkspaceReview(root, '', { mode: 'working' }),
    context: timeline?.context || '已登记项目 · ' + basename(root) };
}

async function update(title, evaluate, targetId) {
  const context = await evaluate(codexContextExpression);
  if (!context) return;
  const { project, threadId } = context;
  const candidates = roots.get(project) || [];
  const key = threadId || 'project:' + project;
  if (!states.has(key)) {
    if (states.size >= 8) states.delete(states.keys().next().value);
    states.set(key, { refreshAt: 0, lookup: {}, tracker: {}, timeline: { turns: [] }, reviewMode: 'working', auditHistory: [], muted: false });
  }
  const state = states.get(key);
  if (!state.muted && Date.now() >= state.refreshAt) {
    if (!candidates.includes(state.disambiguatedRoot)) state.disambiguatedRoot = null;
    state.refreshAt = Date.now() + 6000;
    let next;
    try { next = await refresh(state, threadId, candidates); }
    catch { next = { turns: [], emptyMessage: '无法读取当前目录的改动，请检查目录权限和 Git 安装。' }; }
    if (next.workspaceRoot !== state.timeline?.workspaceRoot) {
      cancelCodexAudit(state);
      state.selected = null;
      state.workspace = null;
      state.auditHistory = [];
    }
    state.timeline = next;
  }
  const { workspaceRoot: root, emptyMessage, duplicateProjects, latestCommit } = state.timeline;
  if (!state.muted) await refreshAuditStaleness(root, state.workspace);
  const options = { codex: true, project: threadId ? '' : project, threadId, context: state.timeline.context,
    emptyMessage, workspaceRoot: root, canAudit: Boolean(root), duplicateProjects, registerCommand: !root ? registerCommand : undefined,
    muted: state.muted, reviewMode: state.reviewMode, latestCommit, workspace: auditView(state.workspace),
    auditHistory: state.auditHistory.map(auditView), ...updater.snapshot() };
  const review = state.muted ? null : buildOverviewPayload(state.timeline, state.selected);
  const result = await syncOverview(evaluate, cdpCache, targetId, title, review, options,
    { codex: true, threadId, project: threadId ? '' : project });
  if (!result?.rendered) return;
  if (result.toggleMute) {
    state.muted = !state.muted;
    state.refreshAt = 0;
  }
  if (duplicateProjects?.includes(result.selectedProjectRoot)) {
    state.disambiguatedRoot = result.selectedProjectRoot;
    state.refreshAt = 0;
  }
  if (['working', 'recent-commit'].includes(result.reviewMode)) {
    state.reviewMode = result.reviewMode;
    state.selected = null;
    state.refreshAt = 0;
  }
  if (result.selectedTurnKey) state.selected = result.selectedTurnKey === review?.latestTurnKey ? null : result.selectedTurnKey;
  if (!state.mounted) {
    console.log('VibeCraft card mounted');
    state.mounted = true;
  }
  if (result.action) void updater.handle(result.action);
  if (result.cancelReview) cancelCodexAudit(state);
  if (state.workspace?.busy) return;
  if (result.clearWorkspaceReview) state.workspace = null;
  if (state.auditHistory[result.selectHistoryIndex]) {
    const picked = state.auditHistory[result.selectHistoryIndex];
    state.workspace = { ...picked, status: 'done', busy: false, error: '', message: picked.report, checkedAt: 0 };
  }
  if (root && result.reviewRequest) void runCodexAuditIntoState(state, root, result.reviewRequest);
}

function pipeTransport() {
  // Chromium pipe messages are NUL-delimited JSON on inherited descriptors 3 and 4.
  const profileArgs = process.argv.includes('--default-profile')
    ? []
    : ['--user-data-dir=' + join(home, 'CodexProfile')];
  const appPath = process.env.VIBECRAFT_CODEX_APP || '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
  const app = spawn(appPath, [
    ...profileArgs, '--remote-debugging-pipe',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  let sequence = 0;
  let buffer = '';
  app.stdio[4].setEncoding('utf8');
  app.stdio[4].on('data', chunk => {
    const frames = (buffer + chunk).split('\0');
    buffer = frames.pop();
    for (const frame of frames) {
      if (!frame) continue;
      const message = JSON.parse(frame);
      pending.get(message.id)?.(message);
    }
  });
  app.stdio[3].on('error', () => app.stdio[3].destroy());
  app.on('exit', () => process.exit(0));
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' timeout'));
      }, 5000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      });
      app.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  const sessions = new Map();
  async function connect(targetId) {
    if (!sessions.has(targetId)) {
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      sessions.set(targetId, sessionId);
    }
    const session = sessions.get(targetId);
    async function evaluate(expression) {
      const response = await call('Runtime.evaluate', { expression, returnByValue: true }, session);
      if (response.exceptionDetails) throw new Error('Card rendering failed');
      return response.result.value;
    }
    return evaluate;
  }
  return {
    running: () => app.exitCode === null,
    connect,
    async pages() {
      const { targetInfos } = await call('Target.getTargets');
      for (const key of sessions.keys()) {
        if (!targetInfos.some(page => page.targetId === key)) sessions.delete(key);
      }
      return targetInfos;
    },
  };
}

const transport = windows ? windowsTransport() : pipeTransport();
let lastError;
let pageCount;
while (transport.running()) {
  try {
    reloadProjects();
    const targetInfos = await transport.pages();
    const pages = targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app://-/index.html'));
    if (pages.length !== pageCount) {
      pageCount = pages.length;
      console.log('Codex windows', pageCount);
    }
    for (const page of pages) {
      try {
        await update(page.title, await transport.connect(page.targetId), page.targetId);
      } catch (error) {
        console.error('Codex 窗口更新失败', page.targetId, error.message);
      }
    }
    lastError = '';
  } catch (error) {
    if (lastError !== error.message) console.error(error.message);
    lastError = error.message;
  }
  await delay(1500);
}
