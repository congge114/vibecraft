import { buildAuditFixPrompt } from '../lib/workspace-review-task.mjs';
import { readCodexProjects } from '../lib/codex-projects.mjs';
import { startAuditFingerprint, refreshAuditStaleness, auditView } from './overview.mjs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runCodexWorkspaceAudit } from './codex-workspace-audit.mjs';
import { readFile, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { captureWorkspaceBaseline, loadBaselineDiffReview } from '../lib/workspace-baseline.mjs';
import { applyIgnores, loadProjectIgnores } from '../lib/ignore-store.mjs';
import { createTurnLensHandlers, applyFindingAction, ignoreHash } from '../sidecars/turn-lens/main.mjs';

const codex = process.argv.includes('--codex');
const uri = codex ? 'ui://vibecraft/codex-review.html' : 'ui://vibecraft/turn-lens.html';
const mimeType = 'text/html;profile=mcp-app';
const openTool = 'show_turn_review';
const refreshTool = 'refresh_turn_review';
const inputSchema = {
  type: 'object',
  properties: { conversationId: { type: 'string', description: 'Current Antigravity conversation UUID' } },
  additionalProperties: false,
};
const tools = [
  {
    name: openTool,
    title: 'VibeCraft 改动解释',
    description: 'Open the VibeCraft code change review in the Antigravity side panel for the current conversation. Use the conversationId supplied by the VibeCraft hook.',
    inputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: uri, visibility: ['model'] },
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'VibeCraft 改动解释' }] },
    },
  },
  {
    name: refreshTool,
    description: 'Refresh the displayed VibeCraft timeline.',
    inputSchema: {
      ...inputSchema,
      properties: { ...inputSchema.properties, etag: { type: 'string' } },
      required: ['conversationId'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
];
const workspaceSchema = {
  type: 'object',
  properties: { mode: { type: 'string', enum: ['working', 'recent-commit', 'since-baseline'] }, workspaceRoot: { type: 'string', description: 'Absolute path of the current local Git workspace' } },
  additionalProperties: false,
};
const startReview = 'start_workspace_audit';
const pollReview = 'get_workspace_audit';
const auditJobs = new Map();

const cancelReview = 'cancel_workspace_audit';
const listProjects = 'list_registered_projects';
const auditHistoryByRoot = new Map();

function jobView(job) {
  return { ...auditView(job), history: (auditHistoryByRoot.get(job.root) || []).map(auditView) };
}

async function runJob(job) {
  const { root, controller } = job;
  try {
    await startAuditFingerprint(root, job);
    if (!job.busy) return;
    job.stage = '调用 Codex';
    const report = await runCodexWorkspaceAudit(root, { mode: job.mode, text: job.text }, undefined, {
      signal: controller.signal, onStage: stage => { if (job.busy) job.stage = stage; },
    });
    if (!job.busy) return;
    Object.assign(job, { status: 'done', report, busy: false, finishedAt: Date.now(), checkedAt: 0 });
    const history = [job, ...(auditHistoryByRoot.get(root) || [])].slice(0, 3);
    auditHistoryByRoot.delete(root);
    if (auditHistoryByRoot.size >= 16) auditHistoryByRoot.delete(auditHistoryByRoot.keys().next().value);
    auditHistoryByRoot.set(root, history);
    await refreshAuditStaleness(root, job);
  } catch (error) {
    if (job.busy) {
      const cancelled = error.code === 'ABORT_ERR' || error.name === 'AbortError' || controller.signal.aborted;
      Object.assign(job, {
        status: cancelled ? 'cancelled' : 'error',
        error: cancelled ? '' : error.message,
        busy: false,
        finishedAt: Date.now(),
      });
    }
  }
}

async function auditResult(name, args) {
  const now = Date.now();
  for (const [id, job] of auditJobs) {
    if (!job.busy && job.expiresAt <= now) auditJobs.delete(id);
  }
  const result = (audit, text, isError = false) => ({
    isError, content: [{ type: 'text', text }], _meta: { audit },
  });
  if (name === pollReview || name === cancelReview) {
    const job = auditJobs.get(args.id) || [...auditHistoryByRoot.values()].flat().find(item => item.id === args.id);
    if (job?.busy && name === cancelReview) {
      Object.assign(job, { status: 'cancelled', busy: false, finishedAt: now });
      job.controller.abort();
    }
    if (job) await refreshAuditStaleness(job.root, job);
    return job
      ? result(jobView(job), '工作区审查状态。')
      : result(null, '这次审查记录已过期或插件已重启。', true);
  }
  if (typeof args.workspaceRoot !== 'string' || !['all', 'file', 'business'].includes(args.mode)
      || (args.text !== undefined && (typeof args.text !== 'string' || args.text.length > 2000))) {
    return result(null, '请选择审查范围，并提供有效的项目目录。', true);
  }
  const canonicalRoot = await realpath(args.workspaceRoot).catch(() => args.workspaceRoot);
  const active = [...auditJobs.values()].find(job => job.root === canonicalRoot && job.busy);
  if (active) return result(null, '该项目已有一项审查正在进行。', true);
  if (auditJobs.size >= 32) return result(null, '审查记录已满，请稍后再试。', true);
  const job = { id: randomUUID(), root: canonicalRoot, busy: true, status: 'running', report: '', error: '', expiresAt: now + 15 * 60_000 };
  Object.assign(job, { controller: new AbortController(), mode: args.mode, text: args.text || '',
    startedAt: now, stage: '检查工作区', staleStatus: 'unknown' });
  auditJobs.set(job.id, job);
  void runJob(job);
  return result(jobView(job), '已开始审查。');
}

const codexTools = [
  {
    name: 'show_workspace_review',
    title: 'VibeCraft 改动解释',
    description: 'Review the current Git workspace changes in VibeCraft. Use the absolute path of the current Codex project.',
    inputSchema: workspaceSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: uri },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    },
  },
  {
    name: 'refresh_workspace_review',
    description: 'Refresh the displayed Git workspace change review.',
    inputSchema: {
      ...workspaceSchema,
      properties: { ...workspaceSchema.properties, etag: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: startReview,
    description: 'Start a read-only workspace audit from the VibeCraft panel.',
    inputSchema: {
      ...workspaceSchema,
      properties: {
        ...workspaceSchema.properties,
        mode: { type: 'string', enum: ['all', 'file', 'business'] },
        text: { type: 'string', maxLength: 2000 },
      },
      required: ['workspaceRoot', 'mode'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: listProjects,
    description: 'List registered local projects.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: cancelReview,
    description: 'Cancel a running workspace audit.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: pollReview,
    description: 'Read the result of a workspace audit started from the VibeCraft panel.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
];
const baselinesByRoot = new Map();
const codexTurnIgnoresByRoot = new Map();
function remember(map, root, value, limit) {
  map.delete(root);
  map.set(root, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

const ignoreTool = {
  name: 'update_finding_ignore',
  description: 'Ignore or restore a finding in the displayed turn or project.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['turnKey', 'scope', 'op'],
    properties: {
      ...(codex ? workspaceSchema.properties : inputSchema.properties),
      turnKey: { type: 'string' }, scope: { type: 'string', enum: ['turn', 'project', 'all'] },
      op: { type: 'string', enum: ['ignore', 'restore', 'restore-all'] },
      entry: { type: 'object' }, fingerprint: { type: 'string' },
      projectFingerprints: { type: 'array', items: { type: 'string' } },
    },
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
};
tools.push(ignoreTool);
codexTools.push(ignoreTool, {
  name: 'manage_workspace_baseline',
  description: 'Capture or clear an in-memory Git baseline.',
  inputSchema: {
    ...workspaceSchema, required: ['action'],
    properties: { workspaceRoot: workspaceSchema.properties.workspaceRoot, action: { type: 'string', enum: ['capture', 'clear'] } },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
});
const resource = { uri, name: 'VibeCraft 改动解释', mimeType };
const { api, asset } = createTurnLensHandlers();

async function readPanel() {
  const [html, css, markdown, app, logo, groups, bridge] = await Promise.all([
    asset('/'), asset('/styles.css'), asset('/safe-markdown.js'), asset('/app.js'), asset('/logo.svg'), asset('/finding-groups.js'),
    readFile(new URL('../sidecars/turn-lens/public/mcp-bridge.js', import.meta.url), 'utf8'),
  ]);
  if ([html, css, markdown, app, logo, groups].some(file => file.status !== 200)) throw new Error('Turn Lens assets unavailable');
  return html.body
    .replace('<script src="/preload.js"></script>', () => `<script>${codex ? "window.turnLensHost = 'codex';" : ''}${bridge}</script>`)
    .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>${css.body}</style>`)
    .replace('src="/logo.svg"', () => `src="data:image/svg+xml;base64,${Buffer.from(logo.body).toString('base64')}"`)
    .replace('<script src="/safe-markdown.js"></script>', () => `<script>${markdown.body}</script>`)
    .replace('<script src="/finding-groups.js"></script>', () => `<script>${groups.body}</script>`)
    .replace('<script src="/app.js"></script>', () => `<script>window.buildAuditFixPrompt = ${buildAuditFixPrompt};\n${app.body}</script>`);
}

// A thread entrypoint opens with {}. Only use an unambiguous host-provided root.
let supportsRoots = false;
let rootsRequestId;
let hostWorkspace;

function requestRoots() {
  hostWorkspace = undefined;
  rootsRequestId = randomUUID();
  const request = { jsonrpc: '2.0', id: rootsRequestId, method: 'roots/list' };
  process.stdout.write(JSON.stringify(request) + '\n');
}

async function workspaceResult(args, tool) {
  const workspace = args.workspaceRoot || hostWorkspace || process.env.VIBECRAFT_CODEX_WORKSPACE;
  const content = text => [{ type: 'text', text }];
  if (!workspace) return { ...(tool === ignoreTool.name || tool === 'manage_workspace_baseline' ? { isError: true } : {}), content: content('请加载当前 Codex 项目的 Git 改动。') };
  try {
    const root = await realpath(workspace);
    if (tool === 'manage_workspace_baseline') {
      if (args.action === 'capture') remember(baselinesByRoot, root, captureWorkspaceBaseline(root), 8);
      else if (args.action === 'clear') baselinesByRoot.delete(root);
      else throw new Error('无效的基线操作。');
    }
    const baseline = baselinesByRoot.get(root);
    const reviewMode = tool === 'manage_workspace_baseline'
      ? (args.action === 'capture' ? 'since-baseline' : 'working')
      : ['recent-commit', 'since-baseline'].includes(args.mode) ? args.mode : 'working';
    if (reviewMode === 'since-baseline' && !baseline) throw new Error('请先记录基线。');
    const memory = codexTurnIgnoresByRoot.get(root) || new Map();
    let projectIgnores = loadProjectIgnores(root);
    const suffix = () => ':' + ignoreHash([reviewMode, baseline?.capturedAt, [...memory], projectIgnores]);
    const tag = suffix();
    const previous = args.etag?.endsWith(tag) && tool !== ignoreTool.name ? args.etag.slice(0, -tag.length) : '';
    const timeline = reviewMode === 'since-baseline'
      ? await loadBaselineDiffReview(baseline, previous)
      : await loadCodexWorkspaceReview(root, previous, { mode: reviewMode });
    function filterTurns() {
      for (const item of timeline.turns || []) {
        const findings = (item.review || item.fallbackReview)?.findings || item.staticAnalysis?.findings || [];
        item.ignoreState = applyIgnores(findings, { turnIgnores: memory.get(item.turnKey) || [], projectIgnores });
      }
    }
    filterTurns();
    if (tool === ignoreTool.name) {
      applyFindingAction(args, { root, memory, turns: timeline.turns || [] });
      if (memory.size) remember(codexTurnIgnoresByRoot, root, memory, 16);
      else codexTurnIgnoresByRoot.delete(root);
      projectIgnores = loadProjectIgnores(root);
      filterTurns();
    }
    timeline.etag = timeline.unchanged ? args.etag : timeline.etag + suffix();
    const baselineMeta = timeline.baselineMeta || (baseline ? { capturedAt: baseline.capturedAt, headSha: baseline.headSha } : null);
    const auditHistory = (auditHistoryByRoot.get(timeline.workspaceRoot || workspace) || []).map(auditView);
    const turn = timeline.turns?.[0];
    const text = timeline.unchanged ? '工作区改动已是最新。' : turn
      ? `VibeCraft 工作区审查包含 ${turn.files.length} 个文件（+${turn.totalAdded} / -${turn.totalRemoved}）。`
      : timeline.emptyMessage || (reviewMode === 'since-baseline' ? '自基线以来没有改动。' : '当前 Git 工作区没有待提交改动。');
    return { content: content(text), _meta: { timeline, reviewMode, auditHistory, hasBaseline: Boolean(baseline), baselineMeta } };
  } catch (error) {
    return { isError: true, content: content(error.cmd ? '读取 Git 工作区改动失败。' : error.message) };
  }
}

async function reviewResult(name, args) {
  const conversationId = args.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const content = text => [{ type: 'text', text }];
  if ((conversationId || name === refreshTool) && !isValidConversationId(conversationId)) {
    return { isError: true, content: content('需要有效的当前会话 ID。') };
  }
  if (!conversationId) {
    return { content: content('请在当前会话中发送「在右栏打开 VibeCraft 改动解释」。') };
  }
  const response = await api('/api/timeline', { conversationId, etag: args.etag });
  if (response.status !== 200) {
    return { isError: true, content: content('无法读取本会话的改动记录。') };
  }
  const { unchanged, etag, turns = [], latestEditedTurnKey } = response.body;
  const editedTurns = turns.filter(turn => turn.files?.length);
  const latest = editedTurns.at(-1);
  const text = unchanged ? '改动记录已是最新。' : latest
    ? `VibeCraft 第 ${latest.turnIndex} 轮跟踪了 ${latest.files.length} 个文件（+${latest.totalAdded} / -${latest.totalRemoved}）。`
    : '本会话暂无代码改动。';
  return {
    content: content(text),
    _meta: { timeline: { conversationId, workspaceRoot: response.body.workspaceRoot, unchanged, etag, turns: editedTurns, latestEditedTurnKey } },
  };
}

const protocolVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function handle({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      supportsRoots = codex && Boolean(params.capabilities?.roots);
      return {
        protocolVersion: protocolVersions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'vibecraft-turn-lens', version: '0.5.0' },
      };
    case 'ping': return {};
    case 'tools/list': return { tools: codex ? codexTools : tools };
    case 'tools/call':
      if (!codex && params.name === ignoreTool.name) {
        const response = await api('/api/ignores/update', params.arguments || {});
        return { isError: response.status !== 200, content: [{ type: 'text', text: response.body.error || '已更新忽略项。' }] };
      }
      if (codex && params.name === listProjects) {
        const { paths } = readCodexProjects();
        return { content: [{ type: 'text', text: '已登记项目' }], _meta: { projects: paths, ...(hostWorkspace ? { hostWorkspace } : {}) } };
      }
      if (codex && [startReview, pollReview, cancelReview].includes(params.name)) return auditResult(params.name, params.arguments ?? {});
      if (codex && codexTools.some(tool => tool.name === params.name)) {
        return workspaceResult(params.arguments ?? {}, params.name);
      }
      if (!codex && (params.name === openTool || params.name === refreshTool)) {
        return reviewResult(params.name, params.arguments ?? {});
      }
      throw Object.assign(new Error('Unknown tool'), { code: -32602 });
    case 'resources/list': return { resources: [resource] };
    case 'resources/read':
      if (params.uri === uri) {
        const panel = { uri, mimeType, text: await readPanel() };
        if (codex) {
          panel._meta = {
            'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['fullscreen'] },
          };
        }
        return { contents: [panel] };
      }
      throw Object.assign(new Error('Unknown resource'), { code: -32002 });
    default: throw Object.assign(new Error('Method not found'), { code: -32601 });
  }
}

for await (const line of input) {
  if (!line.trim()) continue;
  let request;
  let response;
  try {
    request = JSON.parse(line);
    if (rootsRequestId && request?.id === rootsRequestId && !request.method) {
      const roots = request.result?.roots;
      if (roots?.length === 1 && roots[0]?.uri?.startsWith('file:')) {
        try { hostWorkspace = fileURLToPath(roots[0].uri); } catch { hostWorkspace = undefined; }
      }
      continue;
    }
    if (supportsRoots && ['notifications/initialized', 'notifications/roots/list_changed'].includes(request?.method)) {
      requestRoots();
      continue;
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      throw Object.assign(new Error('Invalid request'), { code: -32600 });
    }
    if (request.id === undefined) continue;
    response = { result: await handle(request) };
  } catch (error) {
    const code = Number.isInteger(error.code) ? error.code : (request ? -32603 : -32700);
    response = { error: { code, message: Number.isInteger(error.code) ? error.message : 'Request failed' } };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, ...response })}\n`);
}
