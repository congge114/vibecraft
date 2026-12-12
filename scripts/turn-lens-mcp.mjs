import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { createTurnLensHandlers } from '../sidecars/turn-lens/main.mjs';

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
  properties: { workspaceRoot: { type: 'string', description: 'Absolute path of the current local Git workspace' } },
  additionalProperties: false,
};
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
];
const resource = { uri, name: 'VibeCraft 改动解释', mimeType };
const { api, asset } = createTurnLensHandlers();

async function readPanel() {
  const [html, css, app, logo, bridge] = await Promise.all([
    asset('/'), asset('/styles.css'), asset('/app.js'), asset('/logo.svg'),
    readFile(new URL('../sidecars/turn-lens/public/mcp-bridge.js', import.meta.url), 'utf8'),
  ]);
  if ([html, css, app, logo].some(file => file.status !== 200)) throw new Error('Turn Lens assets unavailable');
  return html.body
    .replace('<script src="/preload.js"></script>', () => `<script>${codex ? "window.turnLensHost = 'codex';" : ''}${bridge}</script>`)
    .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>${css.body}</style>`)
    .replace('src="/logo.svg"', () => `src="data:image/svg+xml;base64,${Buffer.from(logo.body).toString('base64')}"`)
    .replace('<script src="/app.js"></script>', () => `<script>${app.body}</script>`);
}

async function workspaceResult(args) {
  const workspace = args.workspaceRoot || process.env.VIBECRAFT_CODEX_WORKSPACE;
  const content = text => [{ type: 'text', text }];
  if (!workspace) return { content: content('请加载当前 Codex 项目的 Git 改动。') };
  try {
    const timeline = await loadCodexWorkspaceReview(workspace, args.etag);
    const turn = timeline.turns?.[0];
    const text = timeline.unchanged ? '工作区改动已是最新。' : turn
      ? `VibeCraft 工作区审查包含 ${turn.files.length} 个文件（+${turn.totalAdded} / -${turn.totalRemoved}）。`
      : '当前 Git 工作区没有待提交改动。';
    return { content: content(text), _meta: { timeline } };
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
    _meta: { timeline: { conversationId, unchanged, etag, turns: editedTurns, latestEditedTurnKey } },
  };
}

const protocolVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function handle({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: protocolVersions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'vibecraft-turn-lens', version: '0.2.0' },
      };
    case 'ping': return {};
    case 'tools/list': return { tools: codex ? codexTools : tools };
    case 'tools/call':
      if (codex && codexTools.some(tool => tool.name === params.name)) {
        return workspaceResult(params.arguments ?? {});
      }
      if (!codex && (params.name === openTool || params.name === refreshTool)) {
        return reviewResult(params.name, params.arguments ?? {});
      }
      throw Object.assign(new Error('Unknown tool'), { code: -32602 });
    case 'resources/list': return { resources: [resource] };
    case 'resources/read':
      if (params.uri === uri) return { contents: [{ uri, mimeType, text: await readPanel() }] };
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
