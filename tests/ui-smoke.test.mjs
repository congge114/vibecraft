import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordHookEdit } from '../lib/review-store.mjs';
import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';

test('Turn Lens MCP App serves the right-pane UI and refreshes the requested conversation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-mcp-'));
  try {
    const env = { ...process.env, ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: '' };
    const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const uri = 'ui://vibecraft/turn-lens.html';
    recordHookEdit({
      env,
      conversationId,
      cwd: dir,
      toolCall: { name: 'edit_file', args: { Path: join(dir, 'sample.js'), Target: 'old()', Replacement: 'updated()' } },
    });
    const requests = [
      ['initialize', { protocolVersion: '2025-11-25' }],
      ['tools/list'],
      ['resources/read', { uri }],
      ['tools/call', { name: 'show_turn_review', arguments: { conversationId } }],
      ['tools/call', { name: 'show_turn_review', arguments: {} }],
      ['tools/call', { name: 'refresh_turn_review', arguments: { conversationId: '00000000-0000-0000-0000-000000000000' } }],
      ['tools/call', { name: 'refresh_turn_review', arguments: { conversationId: '../invalid' } }],
    ];
    const entry = fileURLToPath(new URL('../scripts/turn-lens-mcp.mjs', import.meta.url));
    const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n');
    const results = execFileSync(process.execPath, [entry], { env, input, encoding: 'utf8' })
      .trim().split('\n').map(line => JSON.parse(line).result);

    assert.ok(results[0].capabilities.resources);
    assert.equal(results[1].tools[0]._meta.ui.resourceUri, uri);
    assert.equal(results[1].tools[0]._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
    const [panel] = results[2].contents;
    assert.equal(panel.mimeType, 'text/html;profile=mcp-app');
    assert.match(panel.text, /ui\/initialize/);
    assert.doesNotMatch(panel.text, /(?:src|href)="\/(preload\.js|app\.js|styles\.css|logo\.svg)"/);
    assert.match(results[3].content[0].text, /1 个文件/);
    assert.equal(results[3]._meta.timeline.turns[0].files[0].relPath, 'sample.js');
    assert.match(results[4].content[0].text, /当前会话/);
    assert.deepEqual(results[5]._meta.timeline.turns, []);
    assert.equal(results[6].isError, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex thread entrypoint reviews a local Git workspace and detects later edits', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vibecraft-codex-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    writeFileSync(join(cwd, 'sample.js'), 'const staged = true;\n');
    execFileSync('git', ['add', 'sample.js'], { cwd });
    writeFileSync(join(cwd, 'sample.js'), 'const staged = true;\nconst unstaged = true;\n');
    writeFileSync(join(cwd, 'new.js'), 'const newFile = 1;\n');
    const entry = fileURLToPath(new URL('../scripts/turn-lens-mcp.mjs', import.meta.url));
    function invoke(requests) {
      const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n');
      return execFileSync(process.execPath, [entry, '--codex'], { input, encoding: 'utf8' })
        .trim().split('\n').map(line => JSON.parse(line).result);
    }
    const [catalog, result] = invoke([
      ['tools/list'],
      ['tools/call', { name: 'show_workspace_review', arguments: { workspaceRoot: cwd } }],
    ]);
    assert.deepEqual(catalog.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
    assert.equal(result._meta.timeline.turns[0].totalAdded, 3);
    const request = ['tools/call', {
      name: 'refresh_workspace_review', arguments: { workspaceRoot: cwd, etag: result._meta.timeline.etag },
    }];
    assert.equal(invoke([request])[0]._meta.timeline.unchanged, true);
    writeFileSync(join(cwd, 'new.js'), 'const newFile = 2;\n');
    assert.notEqual(invoke([request])[0]._meta.timeline.etag, result._meta.timeline.etag);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Turn Lens standalone server serves UI assets, settings, timeline, and BYOK review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-ui-'));
  const appData = join(dir, 'appdata');
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  mkdirSync(join(appData, 'brain', convId), { recursive: true });

  const env = {
    ...process.env,
    ANTIGRAVITY_APP_DATA_DIR: appData,
    VIBECRAFT_DATA_DIR: join(appData, 'plugin_data', 'vibecraft'),
  };

  const server = await startStandaloneServer({ port: 0, env });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /VibeCraft/);
    assert.match(html, /<dialog id="settings-dialog"/);

    const preloadRes = await fetch(`${base}/preload.js`);
    assert.equal(preloadRes.status, 200);

    const timelineRes = await fetch(`${base}/api/timeline?conversationId=${convId}`);
    assert.equal(timelineRes.status, 200);
    const timeline = await timelineRes.json();
    assert.equal(timeline.conversationId, convId);
    assert.deepEqual(timeline.turns, []);

    const updateRes = await fetch(`${base}/api/settings/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewMode: 'manual', minChangedLinesForAuto: 12 }),
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.settings.reviewMode, 'manual');
    assert.equal(updated.settings.minChangedLinesForAuto, 12);

    const badConv = await fetch(`${base}/api/timeline?conversationId=../../etc/passwd`);
    assert.equal(badConv.status, 400);

    const badTurnReview = await fetch(`${base}/api/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId, turnKey: 'turn-999' }),
    });
    assert.equal(badTurnReview.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
