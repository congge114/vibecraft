import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexWorkspaceAudit, runCodexAuditIntoState } from '../scripts/codex-workspace-audit.mjs';
import { fileURLToPath } from 'node:url';
import { recordHookEdit } from '../lib/review-store.mjs';
import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';
import { buildOverviewPayload, toPlainSummary, startAuditFingerprint, refreshAuditStaleness } from '../scripts/overview.mjs';
import { buildOverviewExpression, renderOverviewCard, syncOverview, RENDERER_VERSION } from '../scripts/overview-card.js';
import { checkOverviewUpdate, installOverviewUpdate, windowsAgyBatchInvocation } from '../scripts/overview-updates.mjs';
import { reviewWorkspace } from '../scripts/overview-review.mjs';

test('Overview builds a bounded, structured payload for the selected edited turn', () => {
  assert.equal(toPlainSummary('### 标题\n- **说明**与`代码`\n1. [文档](https://example.com)'), '标题 说明与代码 文档');
  assert.equal(toPlainSummary('123456', 4), '123…');
  assert.equal(buildOverviewPayload({ turns: [{ files: [] }] }), null);
  const finding = {
    title: '提取校验逻辑',
    severity: 'medium',
    axis: 'duplication',
    file: 'src/app.js',
    lines: '12–16',
    explanation: '校验条件重复',
    suggestion: '复用同一个校验函数',
    refactorPrompt: '提取并复用校验函数',
  };
  const first = {
    turnIndex: 1,
    turnKey: 'turn-1',
    userPrompt: '**更新校验**',
    files: Array.from({ length: 32 }, (_, index) => ({
      relPath: index === 0 ? finding.file : `src/file-${index}.js`,
      action: 'edit',
      addedLines: 3,
      removedLines: 1,
      diffLines: ['@@ -1 +1 @@', '-old', ...Array(40).fill('+' + 'x'.repeat(200))],
    })),
    totalAdded: 96,
    totalRemoved: 32,
    review: {
      summary: '- 更新校验规则',
      craftVerdict: { status: 'watch', cohesionScore: 72, restraintScore: 83 },
      findings: [finding],
      fileNotes: { [finding.file]: '使用新规则' },
    },
  };
  const latest = { ...first, turnKey: 'turn-3', turnIndex: 3, files: first.files.slice(0, 1) };
  const timeline = { latestEditedTurnKey: latest.turnKey, turns: [first, { turnKey: 'turn-2', files: [] }, latest] };
  const payload = buildOverviewPayload(timeline, first.turnKey);
  assert.equal(buildOverviewPayload(timeline, 'missing').turnKey, latest.turnKey);
  assert.equal(payload.turnKey, first.turnKey);
  assert.equal(payload.latestTurnKey, latest.turnKey);
  assert.equal(payload.newerTurnsCount, 1);
  assert.equal(buildOverviewPayload(timeline).newerTurnsCount, 0);
  assert.deepEqual(payload.turns, [
    { turnKey: 'turn-3', turnIndex: 3, fileCount: 1 },
    { turnKey: 'turn-1', turnIndex: 1, fileCount: 32 },
  ]);
  assert.deepEqual([payload.cohesionScore, payload.restraintScore], [72, 83]);
  assert.equal(payload.statusLabel, '有可优化点');
  assert.equal(payload.userPrompt, '更新校验');
  assert.equal(payload.summary, '更新校验规则');
  assert.deepEqual(payload.findings, [{ ...finding, id: undefined, ruleId: undefined, fingerprint: undefined,
    location: `${finding.file}:${finding.lines}` }]);
  assert.equal(payload.fileCount, 32);
  assert.equal(payload.files.length, 30);
  assert.equal(payload.files[0].note, '使用新规则');
  assert.equal(payload.files[0].diffLines.length, 35);
  assert.deepEqual(payload.files[0].diffLines.slice(0, 2), ['@@ -1 +1 @@', '-old']);
  assert.equal(payload.files[0].diffLines[2].length, 160);
  assert.deepEqual(payload.files[10].diffLines, []);
  assert.equal(typeof new Function('return ' + renderOverviewCard.toString())(), 'function');
  assert.equal(typeof new Function('return () => ' + buildOverviewExpression('conv-1', payload, null))(), 'function');
});

test('Overview selects stable updates and only installs the checked tag and version', async () => {
  const target = mkdtempSync(join(tmpdir(), 'vibecraft-update-test-'));
  const commit = 'a'.repeat(40);
  const otherCommit = 'b'.repeat(40);
  const manifest = version => JSON.stringify({ name: 'vibecraft', version });
  let observedCommit = otherCommit;
  let artifactVersion = '0.10.0';
  let runtime = 'missing';
  let installs = 0;
  let refs = '';
  const command = async (name, args) => {
    if (args[0] === 'ls-remote') {
      assert.equal(args.at(-1), 'https://github.com/congge114/vibecraft.git');
      return { stdout: refs };
    }
    if (args[0] === 'clone') {
      assert.equal(args[args.indexOf('--branch') + 1], 'v0.10.0');
      const stage = args.at(-1);
      writeFileSync(join(stage, 'plugin.json'), manifest(artifactVersion));
      if (runtime !== 'missing') {
        writeFileSync(join(stage, 'package.json'), manifest(artifactVersion));
        for (const part of ['lib', 'scripts']) {
          if (runtime === 'interrupted' && part === 'scripts') break;
          cpSync(new URL('../' + part, import.meta.url), join(stage, part), { recursive: true });
        }
        if (runtime === 'incomplete') rmSync(join(stage, 'lib/codex-session.mjs'));
      }
    } else if (args.includes('rev-parse')) {
      return { stdout: observedCommit };
    } else if (name === 'agy' && args[1] === 'install') {
      installs++;
      writeFileSync(join(target, 'plugin.json'), readFileSync(join(args[2], 'plugin.json')));
    }
    return { stdout: '' };
  };
  try {
    writeFileSync(join(target, 'plugin.json'), manifest('0.9.0'));
    const options = { command, target };
    assert.match((await checkOverviewUpdate(options)).message, /还没有发布版本/);
    refs = `${otherCommit}\trefs/tags/v1.0.0-beta.1\r\n${commit}\trefs/tags/v0.10.0\r\n${otherCommit}\trefs/tags/v0.9.0\r\n`;
    const { release } = await checkOverviewUpdate(options);
    assert.equal(release.tag, 'v0.10.0');
    await assert.rejects(installOverviewUpdate(release, options), /标签已变动/);
    observedCommit = commit;
    artifactVersion = '0.11.0';
    await assert.rejects(installOverviewUpdate(release, options), /版本与发布标签不一致/);
    assert.equal(installs, 0);
    artifactVersion = '0.10.0';
    assert.match(await installOverviewUpdate(release, options), /已安装 v0.10.0/);
    assert.equal(installs, 1);
    assert.match((await checkOverviewUpdate(options)).message, /已是最新版本/);

    // Verify codex-runtime update mode works without agy CLI
    const codexTarget = mkdtempSync(join(tmpdir(), 'vibecraft-codex-upd-'));
    try {
      writeFileSync(join(codexTarget, 'plugin.json'), manifest('0.9.0'));
      const update = () => installOverviewUpdate(release, { command, target: codexTarget, mode: 'codex-runtime' });
      mkdirSync(join(codexTarget, 'scripts'));
      const entry = join(codexTarget, 'scripts/codex-daily.mjs');
      writeFileSync(entry, 'old');
      for (runtime of ['missing', 'interrupted', 'incomplete']) {
        await assert.rejects(update(), /ENOENT/);
        assert.equal(readFileSync(entry, 'utf8'), 'old');
        assert.equal(readFileSync(join(codexTarget, 'plugin.json'), 'utf8'), manifest('0.9.0'));
      }
      runtime = 'complete';
      const codexRes = await update();
      assert.notEqual(readFileSync(entry, 'utf8'), 'old');
      assert.match(codexRes, /已更新至 v0.10.0/);
      assert.equal(installs, 1, 'codex-runtime mode must not call agy install');
    } finally {
      rmSync(codexTarget, { recursive: true, force: true });
    }
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

test('Overview update passes Windows batch paths through quoted environment variables', () => {
  const bin = 'C:\\Program Files\\Agy & Tools\\agy.cmd';
  const stage = 'C:\\Temp\\update & (draft) %PATH% !test!';
  for (const action of ['validate', 'install']) {
    const args = ['plugin', action, stage, ...(action === 'validate' ? ['--strict'] : [])];
    const [command, actualArgs, options] = windowsAgyBatchInvocation(bin, args, { timeout: 123 });
    assert.equal(command, process.env.ComSpec || 'cmd.exe');
    assert.deepEqual(actualArgs.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
    const strict = action === 'validate' ? ' --strict' : '';
    assert.equal(actualArgs[4], `""%VIBECRAFT_AGY_BIN%" plugin ${action} "%VIBECRAFT_AGY_STAGE%"${strict}"`);
    assert.deepEqual([options.shell, options.windowsVerbatimArguments, options.timeout], [false, true, 123]);
    assert.equal(options.env.VIBECRAFT_AGY_BIN, bin);
    assert.equal(options.env.VIBECRAFT_AGY_STAGE, stage);
  }
});

test('Overview workspace review validates paths, supports all 3 modes, and tolerates trailing non-JSON stream lines', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vibecraft-review-test-'));
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'app.js'), 'export const ok = 1;\n');
    const prompts = [];
    const mockCommand = async (bin, args) => {
      assert.equal(bin, 'agy');
      prompts.push(args.at(-1));
      return {
        stdout: [
          JSON.stringify({ event: 'step', text: 'scanning' }),
          JSON.stringify({ result: { status: 'SUCCESS', response: '审查完成：无严重问题。' } }),
          'trailing non-json log line',
        ].join('\n'),
      };
    };

    await assert.rejects(reviewWorkspace('', { mode: 'all' }, mockCommand), /尚未识别当前会话的项目目录/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'file', text: '../secret.txt' }, mockCommand), /找不到该项目内的文件/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'file', text: '/etc/passwd' }, mockCommand), /相对路径/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'business', text: '' }, mockCommand), /业务描述/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'unknown' }, mockCommand), /未知的审查类型/);

    const allRes = await reviewWorkspace(cwd, { mode: 'all' }, mockCommand);
    const fileRes = await reviewWorkspace(cwd, { mode: 'file', text: 'src/app.js' }, mockCommand);
    const bizRes = await reviewWorkspace(cwd, { mode: 'business', text: '用户登录校验' }, mockCommand);
    assert.equal(allRes, '审查完成：无严重问题。');
    assert.equal(fileRes, '审查完成：无严重问题。');
    assert.equal(bizRes, '审查完成：无严重问题。');
    assert.match(prompts[1], /src\/app\.js|src\\\\app\.js/);
    assert.match(prompts[2], /用户登录校验/);
    assert.match(prompts[0], /不要生成实施计划/);
    assert.match(prompts[0], /无需调用 MCP/);
    assert.match(prompts[0], /最终聊天回复中写出完整中文报告/);

    const withResult = result => async () => ({ stdout: JSON.stringify({ event: 'result', result }) });
    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, withResult({ status: 'SUCCESS', response: '  ' })), /最终聊天回复为空/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, withResult({ status: 'ERROR', error: '服务不可用' })), /服务不可用/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, async () => ({ stdout: '' })), /没有发送结束事件/);

    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, withResult({
      status: 'SUCCESS', response: '部分报告', denied_actions: [{ action: 'mcp', display_name: '批量搜索' }],
    })), /工具权限请求被拒绝.*批量搜索/);

    const enoentCommand = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, enoentCommand), /无法启动 agy/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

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
    assert.deepEqual(results[1].tools.find(tool => tool.name === 'update_finding_ignore')._meta.ui.visibility, ['app']);
    assert.equal(results[1].tools[0]._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
    const [panel] = results[2].contents;
    assert.equal(panel.mimeType, 'text/html;profile=mcp-app');
    assert.match(panel.text, /ui\/initialize/);
    assert.doesNotMatch(panel.text, /(?:src|href)="\/(preload\.js|app\.js|styles\.css|logo\.svg)"/);
    assert.match(results[3].content[0].text, /1 个文件/);
    assert.equal(results[3]._meta.timeline.turns[0].files[0].relPath, 'sample.js');
    const overview = buildOverviewPayload(results[3]._meta.timeline);
    assert.ok(overview.files[0].diffLines.some(line => line.startsWith('+') && line.includes('updated()')),
      JSON.stringify(results[3]._meta.timeline.turns[0].files[0]));
    assert.match(results[4].content[0].text, /当前会话/);
    assert.deepEqual(results[5]._meta.timeline.turns, []);
    assert.equal(results[6].isError, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex workspace audits run the Codex CLI read-only and return its final report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-codex-cli-'));
  try {
    const prompts = [];
    writeFileSync(join(dir, 'refund.js'), 'export const refund = () => 0;');
    const command = async (bin, args) => {
      assert.match(bin, /(?:^|[\\/])codex(?:\.exe)?$/);
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('--ephemeral'));
      prompts.push(args.at(-1));
      writeFileSync(args[args.indexOf('--output-last-message') + 1], '完整报告');
    };
    for (const [mode, text] of [['all', ''], ['file', 'refund.js'], ['business', '如何退款？']]) {
      assert.equal(await runCodexWorkspaceAudit(dir, { mode, text }, command), '完整报告');
    }
    assert.match(prompts[0], /整个项目/);
    assert.match(prompts[1], /refund\.js/);
    assert.match(prompts[2], /如何退款/);
    await assert.rejects(runCodexWorkspaceAudit(dir, { mode: 'file', text: '../outside.js' }, command), /项目内的文件/);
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
    const auditTools = catalog.tools.filter(tool => /workspace_audit$/.test(tool.name));
    assert.equal(auditTools.length, 3);
    assert.ok(auditTools.some(tool => tool.name === 'cancel_workspace_audit'));
    assert.deepEqual(catalog.tools.find(tool => tool.name === 'list_registered_projects')._meta.ui.visibility, ['app']);
    assert.deepEqual(result._meta.auditHistory, []);
    for (const tool of auditTools) assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const [panel, expired] = invoke([
      ['resources/read', { uri: catalog.tools[0]._meta.ui.resourceUri }],
      ['tools/call', { name: 'get_workspace_audit', arguments: { id: 'expired' } }],
    ]);
    assert.equal(panel.contents[0]._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
    assert.match(panel.contents[0].text, /id="workspace-audit-form"/);
    assert.equal(expired.isError, true);
    assert.equal(result._meta.timeline.turns[0].totalAdded, 3);
    const turn = result._meta.timeline.turns[0];
    assert.ok(turn.coverage.loadedFiles > 0);
    assert.deepEqual(turn.coverage, turn.staticAnalysis.coverage);
    assert.equal('enrichedFiles' in turn.staticAnalysis, false);
    const html = panel.contents[0].text;
    assert.ok(html.includes('window.vibecraftMarkdown ='));
    assert.ok(html.indexOf('window.vibecraftMarkdown =') < html.indexOf('window.vibecraftMarkdown.renderMarkdown'));
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    for (const script of scripts) assert.doesNotThrow(() => new Function(script));
    const createElement = localName => ({
      localName, children: [],
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
    });
    const host = {};
    const markdown = scripts.find(script => script.includes('window.vibecraftMarkdown ='));
    new Function('window', 'document', markdown)(host, { createElement, createTextNode: text => text });
    const output = createElement('div');
    host.vibecraftMarkdown.renderMarkdown(output, '# **标题**\n- `代码`\n2. 条目\n<img src=x>');
    assert.deepEqual(output.children.map(node => node.localName), ['h4', 'ul', 'ol', 'p']);
    assert.equal(output.children[0].children[0].textContent, '标题');
    assert.equal(output.children[1].children[0].children[0].localName, 'code');
    assert.equal(output.children[3].children[0], '<img src=x>');
    assert.match(html, /复制全部指令/);
    assert.match(html, /审查此文件/);
    const request = ['tools/call', {
      name: 'refresh_workspace_review', arguments: { workspaceRoot: cwd, etag: result._meta.timeline.etag },
    }];
    assert.equal(invoke([request])[0]._meta.timeline.unchanged, true);
    writeFileSync(join(cwd, 'new.js'), 'const newFile = 2;\n');
    assert.notEqual(invoke([request])[0]._meta.timeline.etag, result._meta.timeline.etag);
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'first'], { cwd });
    const [recent, cancelled, projects] = invoke([
      ['tools/call', { name: 'refresh_workspace_review', arguments: { workspaceRoot: cwd, mode: 'recent-commit' } }],
      ['tools/call', { name: 'cancel_workspace_audit', arguments: { id: 'expired' } }],
      ['tools/call', { name: 'list_registered_projects', arguments: {} }],
    ]);
    assert.equal(recent._meta.timeline.turns[0].turnKey, 'recent-commit');
    assert.ok(recent._meta.timeline.latestCommit?.shortSha);
    assert.equal(cancelled.isError, true);
    assert.ok(Array.isArray(projects._meta.projects));
    for (const name of ['manage_workspace_baseline', 'update_finding_ignore']) {
      assert.deepEqual(catalog.tools.find(tool => tool.name === name)._meta.ui.visibility, ['app']);
    }
    assert.match(html, /window.vibecraftFindingGroups =/);
    assert.doesNotMatch(html, /src="\/finding-groups.js"/);
    for (const id of ['codex-baseline-capture', 'codex-baseline-view', 'codex-baseline-clear', 'ignored-wrap', 'recheck-wrap']) {
      assert.ok(html.includes('id="' + id + '"'));
    }
    const call = (name, args = {}) => ['tools/call', { name, arguments: { workspaceRoot: cwd, ...args } }];
    const entryData = { ruleId: 'sample', fingerprint: 'a'.repeat(64), file: 'new.js' };
    const action = { scope: 'turn', turnKey: turn.turnKey };
    const [captured, diff, cleared, before, ignored, restored] = invoke([
      call('manage_workspace_baseline', { action: 'capture' }),
      call('refresh_workspace_review', { mode: 'since-baseline' }),
      call('manage_workspace_baseline', { action: 'clear' }),
      call('refresh_workspace_review'),
      call('update_finding_ignore', { ...action, op: 'ignore', entry: entryData }),
      call('update_finding_ignore', { ...action, op: 'restore', fingerprint: entryData.fingerprint }),
    ]);
    assert.equal(captured._meta.hasBaseline, true);
    assert.equal(diff._meta.reviewMode, 'since-baseline');
    assert.ok(diff._meta.baselineMeta);
    assert.equal(cleared._meta.hasBaseline, false);
    assert.notEqual(ignored._meta.timeline.etag, before._meta.timeline.etag);
    assert.equal(restored._meta.timeline.etag, before._meta.timeline.etag);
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
    recordHookEdit({ env, conversationId: convId, cwd: dir,
      toolCall: { name: 'edit_file', args: { Path: join(dir, 'sample.js'), Target: 'old()', Replacement: 'updated()' } } });
    const load = async etag => (await fetch(base + '/api/timeline?' + new URLSearchParams({ conversationId: convId, etag }))).json();
    const before = await load('');
    const turnKey = before.turns[0].turnKey;
    const post = data => fetch(base + '/api/ignores/update', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId, turnKey, scope: 'turn', ...data }),
    });
    assert.equal((await post({ op: 'invalid' })).status, 400);
    const entry = { ruleId: 'sample', fingerprint: 'b'.repeat(64), file: 'sample.js' };
    assert.equal((await post({ op: 'ignore', entry })).status, 200);
    const changed = await load(before.etag);
    assert.notEqual(changed.etag, before.etag);
    assert.ok(changed.turns[0].ignoreState);
    assert.equal((await load(changed.etag)).unchanged, true);
    assert.equal((await post({ op: 'restore', fingerprint: entry.fingerprint })).status, 200);
    assert.notEqual((await load(changed.etag)).etag, changed.etag);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual BYOK review rejects a stale turn and accepts a concurrent review of the new edit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-stale-review-'));
  const env = { ANTIGRAVITY_APP_DATA_DIR: dir, VIBECRAFT_DATA_DIR: join(dir, 'data') };
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let beginFirst, releaseFirst, server;
  const firstStarted = new Promise(resolve => { beginFirst = resolve; });
  const firstReply = new Promise(resolve => { releaseFirst = resolve; });
  let requests = 0;
  const fetchImpl = async () => {
    if (++requests === 1) {
      beginFirst();
      await firstReply;
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"headline":"Review"}' } }] }) };
  };
  try {
    server = await startStandaloneServer({ port: 0, env, fetchImpl });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, body) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const settings = await post('/api/settings/update', {
      reviewMode: 'manual', aiProvider: 'openai', aiBaseUrl: 'http://127.0.0.1:11434/v1',
      aiModel: 'test-model', aiApiKey: 'test-key', syncArtifactCard: false,
    });
    assert.equal((await settings.json()).settings.byokReady, true);
    const record = (target, replacement) => recordHookEdit({ env, conversationId, cwd: dir,
      toolCall: { name: 'edit_file', args: { Path: join(dir, 'sample.js'), Target: target, Replacement: replacement } } });
    record('old()', 'newer()');
    const timeline = await (await fetch(base + '/api/timeline?' + new URLSearchParams({ conversationId }))).json();
    const { turnKey } = timeline.turns[0];
    const review = () => post('/api/review', { conversationId, turnKey });
    const stale = review();
    stale.catch(() => {});
    await Promise.race([firstStarted, stale.then(response => assert.fail(`Review completed before BYOK fetch: ${response.status}`))]);
    record('newer()', 'newest()');
    const current = await review();
    assert.equal(current.status, 200, await current.text());
    assert.equal(requests, 2);
    releaseFirst();
    const rejected = await stale;
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'STALE_TURN');
  } finally {
    releaseFirst();
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex Daily keeps the workspace and active audit after a transient refresh failure', async () => {
  const source = readFileSync(new URL('../scripts/codex-daily.mjs', import.meta.url), 'utf8');
  const updateSource = source.slice(source.indexOf('async function refresh('), source.indexOf('function pipeTransport('));
  const previous = {
    timeline: { workspaceRoot: '/first', context: 'previous', turns: [] },
    baseline: { root: '/first' }, ignoredByTurn: new Map([['one', ['ignored']]]),
    workspace: { busy: true }, auditHistory: [{ report: 'saved' }], lookup: {}, refreshAt: 0, reviewMode: 'since-baseline',
  };
  const state = { ...previous };
  const roots = new Map([['project', ['/second']]]);
  let readFails = true;
  let canceled = 0;
  let options;
  const deps = {
    roots, states: new Map([['thread', state]]), codexContextExpression: '', cdpCache: {}, registerCommand: '',
    identifySession: async () => null,
    basename: path => path.slice(1),
    loadCodexWorkspaceReview: async root => {
      if (readFails) throw new Error('temporary read failure');
      return { workspaceRoot: root, turns: [] };
    },
    refreshAuditStaleness: async () => {},
    auditView: audit => audit,
    updater: { snapshot: () => ({}) },
    buildOverviewPayload: () => null,
    loadProjectIgnores: () => [],
    cancelCodexAudit: () => { canceled++; },
    syncOverview: async (_evaluate, _cache, _target, _title, _review, value) => { options = value; },
  };
  const update = new Function(...Object.keys(deps), updateSource + '\nreturn update;')(...Object.values(deps));
  const evaluate = async () => ({ project: 'project', threadId: 'thread' });
  await update('', evaluate, '');
  for (const key of ['timeline', 'baseline', 'ignoredByTurn', 'workspace', 'auditHistory']) assert.equal(state[key], previous[key]);
  assert.deepEqual([...state.ignoredByTurn.keys()], ['one']);
  assert.equal(canceled, 0);
  assert.match(options.context, /暂时无法读取.*已保留上次结果/);
  readFails = false;
  state.refreshAt = 0;
  await update('', evaluate, '');
  assert.equal(state.readError, '');
  assert.equal(options.workspaceRoot, '/second');
  assert.equal(state.baseline, null);
  assert.equal(state.workspace, null);
  assert.equal(canceled, 1);
});

test('Codex project detection and mounting follow the visible thread, even if the first panel is cached', async () => {
  const { codexProjectExpression } = await import('../scripts/overview-card.js');
  const panels = ['first', 'second'].map(name => ({
    visible: false,
    getClientRects() { return this.visible ? [{}] : []; },
    checkVisibility() { return this.visible; },
    querySelector() { return { closest: () => ({ innerText: name + ' · main' }) }; },
  }));
  const document = { querySelectorAll: () => panels, querySelector: () => null };
  const project = new Function('document', 'return ' + codexProjectExpression);
  const render = new Function('document', 'location', 'return ' + buildOverviewExpression('thread', null, { codex: true }));
  for (const index of [1, 0, 1, -1]) {
    panels.forEach((panel, i) => { panel.visible = i === index; });
    assert.equal(project(document), ['first', 'second'][index] ?? '');
    // Stop at the conversation guard, before writing to the DOM.
    assert.equal(render(document, { pathname: '/c/other' }).overview, index !== -1);
  }
});

test('overview groups findings, discloses ignores and rechecks, and only accepts trusted actions', () => {
  const findings = ['a', 'b', 'c'].map((key, id) => ({
    id, ruleId: 'duplicate', fingerprint: key.repeat(64), file: key + '.js', lines: '1-3',
    title: '提取函数', axis: 'duplication', severity: 'medium', refactorPrompt: '提取' + key,
  }));
  const recheck = {
    counts: { stillPresent: 1, notDetected: 1, unverified: 1 },
    items: ['仍存在', '本次未检出', '无法确认'].map((label, i) => ({ label, reason: '证据' + i })),
  };
  const review = buildOverviewPayload({ workspaceRoot: '/sample', turns: [{
    turnKey: 'workspace', files: [{ path: 'a.js' }], fallbackReview: { findings }, recheck,
  }] }, '', { projectIgnores: [findings[2]] });
  assert.equal(review.ignoreSummary.ignoredCount, 1);
  const expression = buildOverviewExpression('test', review, {});
  const createElement = () => ({
    dataset: {}, style: { setProperty() {} }, children: [], setAttribute() {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
  });
  const source = expression.slice(0, expression.lastIndexOf('return renderOverviewCard('));
  const { updateSummarySlot, consumePendingActions } = new Function('document', 'Option',
    'return ' + source + 'return { updateSummarySlot, consumePendingActions }; })()')({ createElement }, class {});
  const card = createElement();
  const body = createElement();
  const header = { children: [createElement(), createElement(), createElement()], nextElementSibling: body };
  const render = hasBaseline => updateSummarySlot(card, { querySelector: () => header }, 'test', review,
    { codex: true, canAudit: true, hasBaseline }, false);
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const click = text => {
    const button = flatten(body).find(node => node.textContent === text);
    assert.ok(button, text);
    button.onclick({ isTrusted: false });
    assert.deepEqual(consumePendingActions(card, true), {});
    button.onclick({ isTrusted: true });
    return consumePendingActions(card, true);
  };
  render(false);
  const labels = flatten(body).map(node => node.textContent).join(' ');
  for (const label of ['×2 处', '复制本类全部指令', '已忽略 1 条（不计为已解决', '仍存在 1 · 本次未检出 1 · 无法确认 1', '证据2']) {
    assert.ok(labels.includes(label), label);
  }
  assert.equal(click('本次忽略').ignoreAction.scope, 'turn');
  assert.equal(click('项目忽略').ignoreAction.scope, 'project');
  assert.equal(click('恢复').ignoreAction.fingerprint, findings[2].fingerprint);
  assert.deepEqual(click('全部恢复').ignoreAction.projectFingerprints, [findings[2].fingerprint]);
  assert.equal(click('记录基线').baselineAction, 'capture');
  render(true);
  assert.equal(click('自基线以来').reviewMode, 'since-baseline');
  assert.equal(click('清除基线').baselineAction, 'clear');
});

test('overview preserves fallback coverage and serializes both Markdown helpers', () => {
  const coverage = { totalFiles: 9, loadedFiles: 1, truncatedFiles: 8 };
  const payload = buildOverviewPayload({ turns: [{
    turnKey: 'workspace', files: [{ path: 'x.js' }], coverage,
    staticAnalysis: { totalFindings: 17 },
    fallbackReview: {
      headline: '本地检查', summary: '仅检查部分文件',
      craftVerdict: { status: 'incomplete', cohesionScore: null, restraintScore: null },
    },
  }] });
  assert.equal(payload.headline, '本地检查');
  assert.equal(payload.summary, '仅检查部分文件');
  assert.equal(payload.statusLabel, '未能完成体检');
  assert.equal(payload.cohesionScore, '—');
  assert.equal(payload.totalFindings, 17);
  assert.deepEqual(payload.coverage, coverage);
  const expression = buildOverviewExpression('conv-1', payload, {});
  assert.match(expression, /function appendInline/);
  assert.match(expression, /function renderMarkdown/);
  assert.match(expression, /复制深度解读指令/);
  assert.match(expression, /审查此文件/);
  for (const marker of ['function buildAuditFixPrompt', 'function consumePendingActions', 'function probeOverviewCard',
    '静音本会话', '恢复显示', '回到最新', '查看最近一次提交', 'duplicateProjects', '复制登记命令', '取消审查',
    '审查后代码已变化', '复制为待核实修复指令', '最近审查结果']) assert.ok(expression.includes(marker), marker);
  assert.doesNotMatch(expression, /requestSubmit\(/);
  assert.doesNotThrow(() => new Function('return () => ' + expression));
});

test('invalid file audit keeps the failure separate from the report and retains retry input', async () => {
  const state = {};
  const request = { mode: 'file', text: '../outside.js' };
  const task = runCodexAuditIntoState(state, '', request);
  assert.equal(state.workspace.status, 'running');
  await task;
  assert.equal(state.workspace.busy, false);
  assert.equal(state.workspace.status, 'error');
  assert.ok(state.workspace.error);
  assert.equal(state.workspace.report, '');
  assert.equal(state.workspace.text, request.text);
});

test('syncOverview mounts once, probes, chunks UTF-8 data and recovers after reload', async () => {
  const host = {};
  const cache = new Map();
  const calls = [];
  const evaluate = async expression => {
    calls.push(expression);
    const value = new Function('globalThis', 'return ' + expression)(host);
    if (value === true && expression.includes('function renderOverviewCard')) {
      assert.equal(host.__vibecraftOverview.version, RENDERER_VERSION);
      host.__vibecraftOverview.render = (id, review) => ({ rendered: true, review });
      host.__vibecraftOverview.probe = () => ({ rendered: true, toggleMute: true });
    }
    return value;
  };
  const sync = review => syncOverview(evaluate, cache, 'page', 'conv', review, {});
  assert.equal((await sync('a')).review, 'a');
  assert.equal(calls.length, 2);
  assert.equal((await sync('a')).toggleMute, true);
  assert.ok(calls.at(-1).length < 180);
  assert.equal((await sync('b')).review, 'b');
  assert.equal(calls.length, 4);
  const big = '变😀'.repeat(12000);
  assert.equal((await sync(big)).review, big);
  assert.ok(calls.slice(4).filter(call => call.includes('r.chunk(')).length > 1);
  host.__vibecraftOverview.probe = () => ({ needsRender: true });
  assert.equal((await sync(big)).review, big);
  delete host.__vibecraftOverview;
  assert.equal((await sync(big)).review, big);
  assert.equal(calls.filter(call => call.includes('function renderOverviewCard')).length, 2);
});

test('overview audit staleness detects file edits after audit starts', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vibecraft-stale-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    writeFileSync(join(cwd, 'a.js'), 'export const v = 1;\n');
    const state = { status: 'done', mode: 'file', text: 'a.js' };
    await startAuditFingerprint(cwd, state);
    await refreshAuditStaleness(cwd, state);
    assert.equal(state.staleStatus, 'fresh');
    writeFileSync(join(cwd, 'a.js'), 'export const v = 2;\n');
    state.checkedAt = 0;
    await refreshAuditStaleness(cwd, state);
    assert.equal(state.staleStatus, 'stale');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('fixed Codex preview resolves its workspace and exposes a completed audit job', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vc-preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd });
  const server = await startStandaloneServer({ codexWorkspace: cwd, port: 0 });
  t.after(() => server.close());
  const url = new URL(server.previewUrl);
  const preload = await (await fetch(new URL('/preload.js', url))).text();
  const window = {};
  const request = (path, options) => path === '/api/workspace-audit'
    ? Response.json({ report: '审查完成' }) : fetch(new URL(path, url), options);
  Function('window', 'location', 'fetch', preload)(window, url, request);
  const bridge = window.turnLensMcp;
  assert.ok(bridge.fixedWorkspace);
  const data = await bridge.timeline('');
  assert.ok(bridge.workspaceRoot);
  assert.equal(bridge.workspaceRoot, data.workspaceRoot);
  const job = await bridge.auditWorkspace('all', '');
  assert.equal(job.status, 'done');
  assert.equal(job.report, '审查完成');
  assert.match(window.buildAuditFixPrompt(job.report, job), /待核实修复指令/);
});
