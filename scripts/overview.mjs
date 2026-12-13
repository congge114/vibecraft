import { applyIgnores, loadProjectIgnores, getTurnIgnores, updateTurnIgnore, addProjectIgnore, removeProjectIgnore } from '../lib/ignore-store.mjs';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildLocalFallbackReview } from '../lib/ai-reviewer.mjs';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadConversationTimeline } from '../lib/review-store.mjs';
import { computeWorkspaceFingerprint, evaluateStaleStatus } from '../lib/workspace-review-task.mjs';
import { reviewWorkspace } from './overview-review.mjs';
import { getSessionMuted, setSessionMuted } from '../lib/review-presenter.mjs';
import { buildOverviewExpression, syncOverview } from './overview-card.js';
import { createOverviewUpdater } from './overview-updates.mjs';

function defaultPortFile() {
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');
}

const portFile = process.env.ANTIGRAVITY_CDP_PORT_FILE || defaultPortFile();
const once = process.argv.includes('--once');
const clear = process.argv.includes('--clear');
const score = (value) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : '—';
const updater = createOverviewUpdater({ mode: 'agy' });

const workspaceReviews = new Map();
const selectedTurns = new Map();
const MAX_TRACKED_CONVERSATIONS = 64;

function setBounded(map, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_TRACKED_CONVERSATIONS) map.delete(map.keys().next().value);
  map.set(key, value);
}

const cdpCache = new Map();

export async function startAuditFingerprint(root, state) {
  state.staleStatus = 'unknown';
  try {
    state.startFingerprint = await computeWorkspaceFingerprint(root, state);
  } catch {
    state.startFingerprint = null;
  }
}

export async function refreshAuditStaleness(root, state) {
  if (state?.status !== 'done' || Date.now() - (state.checkedAt || 0) < 5000) return;
  state.checkedAt = Date.now();
  try {
    const current = await computeWorkspaceFingerprint(root, state);
    state.staleStatus = evaluateStaleStatus(state.startFingerprint, current);
  } catch {
    state.staleStatus = 'unknown';
  }
}

export function auditView(state) {
  if (!state) return null;
  const { startFingerprint, checkedAt, controller, expiresAt, root, ...view } = state;
  return view;
}

function cancelReview(id) {
  const entry = workspaceReviews.get(id);
  if (!entry?.workspace?.busy) return;
  entry.seq++;
  entry.controller.abort();
  Object.assign(entry.workspace, { busy: false, status: 'cancelled', message: '审查已取消', finishedAt: Date.now() });
}

async function handleReview(id, request, signal) {
  const entry = workspaceReviews.get(id) || { seq: 0, history: [] };
  if (entry.workspace?.busy) return;
  const seq = ++entry.seq;
  const controller = entry.controller = new AbortController();
  const state = entry.workspace = { status: 'running', busy: true, mode: request.mode, text: request.text || '',
    startedAt: Date.now(), report: '', error: '', message: '', stage: '检查工作区' };
  setBounded(workspaceReviews, id, entry);
  try {
    const { workspaceRoot } = loadConversationTimeline({ conversationId: id, onlyLatest: true });
    state.root = workspaceRoot;
    await startAuditFingerprint(workspaceRoot, state);
    if (seq !== entry.seq) return;
    state.stage = '调用 AGY';
    const report = await reviewWorkspace(workspaceRoot, request, undefined, {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      onStage: stage => { if (seq === entry.seq) state.stage = stage; },
    });
    if (seq !== entry.seq) return;
    Object.assign(state, { status: 'done', report, message: report, finishedAt: Date.now(), busy: false });
    entry.history = [state, ...entry.history].slice(0, 3);
    state.checkedAt = 0;
    await refreshAuditStaleness(workspaceRoot, state);
  } catch (error) {
    if (seq === entry.seq) {
      const cancelled = error.code === 'ABORT_ERR' || error.name === 'AbortError' || controller.signal.aborted;
      Object.assign(state, {
        status: cancelled ? 'cancelled' : 'error',
        error: cancelled ? '' : error.message,
        message: cancelled ? '审查已取消' : error.message,
        finishedAt: Date.now(),
        busy: false,
      });
    }
  }
}

export function toPlainSummary(text, maxLen = 320) {
  const plain = String(text ?? '')
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')
    .replace(/!?(?:\[([^\]]+)\])\([^\n)]*\)/g, '$1')
    .replace(/^[ \t]*(?:(?:#{1,6}|>+|[-+*]|\d+[.)])[ \t]+)+/gm, '')
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
    .replace(/`+([^`]+)`+|(\*{1,3}|~~|\b_{1,3})(?=\S)(.+?)(?<=\S)\2/g,
      (_match, code, _marker, emphasis) => code ?? emphasis)
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return maxLen > 0 ? plain.slice(0, maxLen - 1).trimEnd() + '…' : '';
}

export function buildOverviewPayload(timeline, selectedTurnKey = '', ignoreContext = null) {
  const edited = (timeline?.turns || []).filter(item => item.files?.length);
  const latest = edited.find(item => item.turnKey === timeline.latestEditedTurnKey)
    || edited.reduce((latest, item) => !latest || item.turnIndex > latest.turnIndex ? item : latest, null);
  const turn = edited.find(item => item.turnKey === selectedTurnKey) || latest;
  if (!turn) return null;
  const review = turn.review || turn.fallbackReview || buildLocalFallbackReview(turn);
  const turnIgnores = ignoreContext?.turnIgnoresByTurn?.[turn.turnKey] || ignoreContext?.turnIgnores || [];
  const projectIgnores = ignoreContext?.projectIgnores || [];
  const { activeFindings, ignoredFindings, ...ignoreSummary } = applyIgnores(review.findings || [], { turnIgnores, projectIgnores });
  const describe = ({ id, ruleId, fingerprint, file, lines, title, severity, axis, location }) => ({
    id, ruleId, fingerprint, file, lines, title, severity, axis, location: location || [file, lines].filter(Boolean).join(':'),
  });
  const verdict = review.craftVerdict || turn.staticAnalysis || {};
  const status = verdict.status || 'watch';
  const isAI = Boolean(turn.review);
  const selectedIdx = edited.indexOf(turn);
  const newerTurnsCount = turn.turnKey === latest.turnKey || selectedIdx < 0 ? 0 : edited.length - 1 - selectedIdx;
  return {
    latestTurnKey: latest.turnKey,
    newerTurnsCount,
    turnKey: turn.turnKey,
    turnIndex: turn.turnIndex,
    source: isAI ? 'ai' : 'static',
    sourceLabel: isAI ? 'AI 深度解读' : '静态体检',
    status,
    statusLabel: ignoredFindings.length && status === 'good' ? '含已忽略项' : { na: '无适用代码', incomplete: '未能完成体检', good: '结构健康', watch: '有可优化点', refactor: '建议重构' }[status] || '有可优化点',
    cohesionScore: score(verdict.cohesionScore),
    restraintScore: score(verdict.restraintScore),
    headline: review.headline || '本轮代码改动',
    userPrompt: toPlainSummary(turn.userPrompt || turn.userText, 120),
    summary: toPlainSummary(isAI ? (review.summary || turn.assistantSummary) : (turn.fallbackReview?.summary || turn.assistantSummary || review.summary)),
    addedLines: turn.totalAdded || 0,
    removedLines: turn.totalRemoved || 0,
    turns: edited.slice(-12).reverse().map(({ turnKey, turnIndex, files, savedAt }) => ({ turnKey, turnIndex, fileCount: files.length, ...(savedAt && { savedAt }) })),
    notes: [verdict.cohesionNote && `复用 · ${verdict.cohesionNote}`, verdict.restraintNote && `克制 · ${verdict.restraintNote}`].filter(Boolean),
    highlights: isAI ? (review.changeHighlights || []).map(item => ({
      title: item.title,
      body: item.why,
    })) : [],
    files: turn.files.slice(0, 30).map((file, index) => {
      const path = file.relPath || file.path || '改动文件';
      const diff = file.diffLines ?? file.diffText ?? file.diffPreview ?? '';
      const lines = index >= 10 ? [] : Array.isArray(diff) ? diff : diff.split(/\r?\n/, 35);
      return {
        path,
        action: file.action,
        addedLines: file.addedLines || 0,
        removedLines: file.removedLines || 0,
        note: isAI && review.fileNotes && Object.hasOwn(review.fileNotes, path) ? review.fileNotes[path] : '',
        diffLines: lines.filter(line => typeof line === 'string' && line.length).slice(0, 35).map(line => line.slice(0, 160)),
      };
    }),
    fileCount: turn.files.length,
    coverage: turn.coverage || turn.staticAnalysis?.coverage,
    totalFindings: (!isAI && turn.staticAnalysis?.totalFindings) || review.totalFindings || review.findings?.length || 0,
    canProjectIgnore: Boolean(timeline?.workspaceRoot),
    recheck: turn.recheck || null,
    ignoreSummary,
    ignoredFindings: ignoredFindings.map(item => ({ ...describe(item), ignoreScope: item.ignoreScope })),
    findings: activeFindings.map(item => ({
      ...describe(item),
      explanation: item.explanation,
      suggestion: item.suggestion,
      refactorPrompt: item.refactorPrompt,
    })),
  };
}

function loadOverviewReview(conversationId) {
  const timeline = loadConversationTimeline({ conversationId, onlyLatest: false });
  return buildOverviewPayload(timeline, selectedTurns.get(conversationId), {
    turnIgnoresByTurn: getTurnIgnores({ conversationId }),
    projectIgnores: loadProjectIgnores(timeline.workspaceRoot),
  });
}

async function updateRenderer(endpoint, conversationId, review, interactive) {
  if (!interactive) return evaluateOverview(endpoint, buildOverviewExpression(conversationId, review, null));
  const entry = workspaceReviews.get(conversationId);
  const workspace = entry?.workspace;
  await refreshAuditStaleness(workspace?.root, workspace);
  const update = {
    ...updater.snapshot(), muted: getSessionMuted({ conversationId }),
    workspace: auditView(workspace), auditHistory: entry?.history.map(auditView) || [],
  };
  return syncOverview(expression => evaluateOverview(endpoint, expression), cdpCache, endpoint.href,
    conversationId, review, update);
}

export function evaluateOverview(endpoint, expression) {
  return new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(endpoint);
    let settled = false;
    const timer = setTimeout(() => finish(new Error('桌面调试接口响应超时。')), 4000);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolvePromise(value);
    }
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    }, { once: true });
    socket.addEventListener('error', () => finish(new Error('无法连接桌面调试窗口。')), { once: true });
    socket.addEventListener('close', () => finish(new Error('桌面调试连接已关闭。')), { once: true });
    socket.addEventListener('message', ({ data }) => {
      let response;
      try { response = JSON.parse(data); } catch { return finish(new Error('桌面调试消息解析失败。')); }
      if (response?.id !== 1) return;
      if (response.error || response.result?.exceptionDetails) {
        const detail = response.result?.exceptionDetails?.exception?.description
          || response.result?.exceptionDetails?.text
          || response.error?.message
          || '';
        finish(new Error(detail ? `总览组件执行失败：${detail}` : '总览组件执行失败。'));
      } else {
        finish(null, response.result?.result?.value);
      }
    });
  });
}

export function isLocalConversationPage(page) {
  return ['http:', 'https:'].includes(page.protocol)
    && ['127.0.0.1', 'localhost', '[::1]'].includes(page.hostname)
    && !page.username && !page.password && /^\/c\/[^/]+/.test(page.pathname);
}

async function refresh(remove = false) {
  const port = Number((await readFile(portFile, 'utf8')).split('\n')[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Antigravity 调试端口不可用。');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!response.ok) throw new Error(`Antigravity 调试接口返回 HTTP ${response.status}。`);
  const active = [];
  for (const target of await response.json()) {
    if (target?.type !== 'page' || !target.webSocketDebuggerUrl || !target.url) continue;
    let page;
    let endpoint;
    try {
      page = new URL(target.url);
      endpoint = new URL(target.webSocketDebuggerUrl);
    } catch {
      continue;
    }
    if (!isLocalConversationPage(page)) continue;
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || endpoint.port !== String(port) || !endpoint.pathname.startsWith('/devtools/page/')) continue;
    const [, id] = page.pathname.match(/^\/c\/([^/]+)/) || [];
    if (!isValidConversationId(id) && !remove) continue;
    const review = remove ? null : loadOverviewReview(id);
    active.push(updateRenderer(endpoint, id || '', review, !remove && !once));
  }
  return Promise.allSettled(active);
}

async function applyRefreshResults(results, signal) {
  const action = results.find(result => result.value?.action)?.value.action;
  if (action) void updater.handle(action);
  for (const { value } of results) {
    if (!value) continue;
    const id = value.conversationId;
    if (value.ignoreAction) {
      try {
        const { op, scope, turnKey, entry, fingerprint, projectFingerprints = [] } = value.ignoreAction;
        const timeline = loadConversationTimeline({ conversationId: id, onlyLatest: false });
        const root = timeline.workspaceRoot;
        const review = buildOverviewPayload(timeline, turnKey, { projectIgnores: loadProjectIgnores(root) });
        if (review?.turnKey === turnKey) {
          if (scope === 'turn' || (scope === 'all' && op === 'restore-all')) {
            updateTurnIgnore({ conversationId: id, turnKey, op, entry, fingerprint });
          }
          if (root && scope === 'project' && op === 'ignore') addProjectIgnore(root, entry);
          if (root && scope === 'project' && op === 'restore') removeProjectIgnore(root, fingerprint);
          if (root && scope === 'all' && op === 'restore-all') {
            for (const item of review.ignoredFindings) {
              if (projectFingerprints.includes(item.fingerprint)) removeProjectIgnore(root, item.fingerprint);
            }
          }
        }
      } catch (error) { console.warn('无法更新忽略项', error.message); }
    }
    if (value.toggleMute) setSessionMuted({ conversationId: id, muted: !getSessionMuted({ conversationId: id }) });
    if (value.selectedTurnKey) {
      if (loadOverviewReview(id)?.latestTurnKey === value.selectedTurnKey) selectedTurns.delete(id);
      else setBounded(selectedTurns, id, value.selectedTurnKey);
    }
    if (value.cancelReview) cancelReview(id);
    const entry = workspaceReviews.get(id);
    if (entry && !entry.workspace?.busy) {
      if (value.clearWorkspaceReview) entry.workspace = null;
      else if (entry.history[value.selectHistoryIndex]) {
        entry.workspace = { ...entry.history[value.selectHistoryIndex], status: 'done', busy: false, error: '', checkedAt: 0 };
      }
    }
    if (value.reviewRequest) void handleReview(value.conversationId, value.reviewRequest, signal);
  }
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

async function runOnceMode() {
  try {
    const results = await refresh(clear);
    console.log(JSON.stringify(results.map(result => result.status === 'fulfilled' ? result.value : { error: result.reason.message })));
    if (!clear && !results.some(result => result.value?.rendered)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function runWatchLoop() {
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  console.log('VibeCraft 正在同步 Antigravity 的右侧总览。');
  let lastError = '';
  while (!stop.signal.aborted) {
    try {
      await applyRefreshResults(await refresh(), stop.signal);
      lastError = '';
    } catch (error) {
      if (error.message !== lastError) console.error(error.message);
      lastError = error.message;
    }
    if (!stop.signal.aborted) await delay(2500, undefined, { signal: stop.signal }).catch(() => {});
  }
  await refresh(true).catch(() => {});
}

async function main() {
  if (typeof WebSocket !== 'function') {
    console.error('VibeCraft 总览需要 Node.js 22 或更新版本。');
    process.exitCode = 1;
    return;
  }
  if (once || clear) {
    await runOnceMode();
    return;
  }
  await runWatchLoop();
}

function canonicalPath(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

const isDirectRun = process.argv[1] && canonicalPath(fileURLToPath(import.meta.url)) === canonicalPath(process.argv[1]);
if (isDirectRun) await main();
