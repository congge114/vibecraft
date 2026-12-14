import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLUGIN_ROOT, isPathInside } from '../lib/paths.mjs';
import { createSettingsStore, validateBaseUrl } from '../lib/settings.mjs';
import { cleanUserText, extractToolEdits, isEditToolCall, parseTranscriptTurns } from '../lib/transcript-parser.mjs';
import { analyzeTurnCraft, isAnalyzableCodeFile } from '../lib/craft-analyzer.mjs';
import { finalizeHookTurn, loadConversationTimeline, recordHookEdit, saveTurnReview } from '../lib/review-store.mjs';
import { buildLocalFallbackReview, normalizeReviewPayload, requestByokReview } from '../lib/ai-reviewer.mjs';
import { analyzeFiles } from '../lib/codex-workspace-review.mjs';
import { ARTIFACT_FILENAME } from '../lib/review-presenter.mjs';
import { assertSafeTargetDir, runInstaller } from '../scripts/install.mjs';

function makeTempDir(prefix = 'vibecraft-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('cleanUserText strips Antigravity XML wrappers and ignores pure slash commands', () => {
  const wrapped = '<USER_REQUEST>\n帮我整理重复逻辑\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
  assert.equal(cleanUserText(wrapped), '帮我整理重复逻辑');
  assert.equal(cleanUserText('/compact'), '');
  assert.equal(cleanUserText('<USER_REQUEST>/clear</USER_REQUEST>'), '');
});

test('extractToolEdits parses edit_file, write_file, and apply_edits calls safely', () => {
  const edit1 = extractToolEdits({
    name: 'edit_file',
    args: { Path: '/repo/src/a.js', Target: 'const x = 1;\n', Replacement: 'const x = 2;\nconst y = 3;\n' },
  }, '/repo');
  assert.equal(edit1.length, 1);
  assert.equal(edit1[0].relPath, 'src/a.js');
  assert.equal(edit1[0].action, 'edit');
  assert.ok(edit1[0].addedLines >= 1);

  const batch = extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: {
      cwd: '/repo',
      edits: [
        { path: 'src/b.js', create: 'export const ok = true;\n' },
        { path: 'src/c.js', hunks: [{ target: 'old()', replacement: 'newOne()\nnewTwo()' }] },
      ],
    },
  }, '/repo');
  assert.equal(batch.length, 2);
  assert.equal(batch[0].action, 'create');
  assert.equal(batch[1].relPath, 'src/c.js');

  const wtf = extractToolEdits({
    name: 'write_to_file',
    args: { TargetFile: '/repo/src/d.js', CodeContent: 'export const v = 1;\n', Overwrite: true },
  }, '/repo');
  assert.equal(wtf.length, 1);
  assert.equal(wtf[0].relPath, 'src/d.js');
  assert.equal(wtf[0].action, 'edit');

  assert.deepEqual(extractToolEdits({ name: 'read_file', args: { Path: '/repo/x.js' } }, '/repo'), []);
});

test('parseTranscriptTurns segments turns and recovers truncated fields from full log', () => {
  const dir = makeTempDir();
  try {
    const compactPath = join(dir, 'transcript.jsonl');
    const fullPath = join(dir, 'transcript_full.jsonl');

    const compactLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-12T01:00:00Z', content: '<USER_REQUEST>优化解析器</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:10Z',
        content: '正在修改...',
        truncated_fields: ['tool_calls'],
        tool_calls: [],
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T01:00:20Z', content: '已完成解析器优化。' }),
      'not valid json line',
    ];
    const fullLines = [
      compactLines[0],
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:10Z',
        content: '正在修改...',
        tool_calls: [
          { name: 'edit_file', args: { Path: '/repo/src/parser.js', Target: 'a\n', Replacement: 'a\nb\nc\n' } },
        ],
      }),
      compactLines[2],
    ];
    writeFileSync(compactPath, compactLines.join('\n') + '\n');
    writeFileSync(fullPath, fullLines.join('\n') + '\n');

    const parsed = parseTranscriptTurns(compactPath, { fullPath, workspaceRoot: '/repo' });
    assert.equal(parsed.turns.length, 1);
    assert.equal(parsed.turns[0].turnKey, 'turn-1');
    assert.equal(parsed.turns[0].userPrompt, '优化解析器');
    assert.equal(parsed.turns[0].files.length, 1);
    assert.equal(parsed.turns[0].files[0].relPath, 'src/parser.js');
    assert.match(parsed.turns[0].assistantSummary, /解析器优化/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft-analyzer detects both repeated copy-paste blocks and over-engineered factories', () => {
  const dir = makeTempDir();
  try {
    const dupFile = join(dir, 'dup.js');
    writeFileSync(dupFile, [
      'export function handleCreate(req) {',
      '  const token = req.headers.authorization;',
      '  if (!token || !token.startsWith("Bearer ")) {',
      '    return { status: 401, error: "unauthorized" };',
      '  }',
      '  const payload = JSON.parse(req.body || "{}");',
      '  if (!payload.name) return { status: 400, error: "missing name" };',
      '  return { status: 200, data: payload.name.trim() };',
      '}',
      '',
      'export function handleUpdate(req) {',
      '  const token = req.headers.authorization;',
      '  if (!token || !token.startsWith("Bearer ")) {',
      '    return { status: 401, error: "unauthorized" };',
      '  }',
      '  const payload = JSON.parse(req.body || "{}");',
      '  if (!payload.name) return { status: 400, error: "missing name" };',
      '  return { status: 200, data: payload.name.trim() };',
      '}',
    ].join('\n'));

    const overFile = join(dir, 'over.ts');
    writeFileSync(overFile, [
      'abstract class AbstractUserStrategyFactory {',
      '  abstract create(): UserStrategyAdapter;',
      '}',
      'class DefaultUserStrategyAdapter {',
      '  execute(a: boolean, b: boolean, c: boolean, d: boolean) {',
      '    return runCore(a, b, c, d);',
      '  }',
      '}',
      'function wrapRun(x: number) {',
      '  return runCore(x);',
      '}',
    ].join('\n'));

    const analysis = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [
        { path: dupFile, relPath: 'dup.js', action: 'create', addedLines: 19, removedLines: 0, diffPreview: '' },
        { path: overFile, relPath: 'over.ts', action: 'create', addedLines: 11, removedLines: 0, diffPreview: '' },
      ],
    });

    assert.ok(analysis.findings.some((f) => f.axis === 'duplication'), 'should detect duplicate code block');
    assert.ok(analysis.findings.some((f) => f.axis === 'overengineering'), 'should detect over-engineering patterns');
    assert.ok(analysis.cohesionScore < 92);
    assert.ok(analysis.restraintScore < 94);

    // JSON / Markdown files should not trigger false-positive code duplication alerts
    const jsonA = join(dir, 'a.json');
    const jsonB = join(dir, 'b.json');
    const sampleJson = JSON.stringify({ name: 'a', version: '1.0', desc: 'x', author: 'y', license: 'MIT' }, null, 2);
    writeFileSync(jsonA, sampleJson);
    writeFileSync(jsonB, sampleJson);
    const docsRes = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [
        { path: jsonA, relPath: 'a.json', action: 'create', addedLines: 7, removedLines: 0 },
        { path: jsonB, relPath: 'b.json', action: 'create', addedLines: 7, removedLines: 0 },
      ],
    });
    assert.equal(docsRes.findings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review-store + hook flow + save-review CLI integrate end-to-end', () => {
  const dir = makeTempDir();
  const convId = '11111111-2222-3333-4444-555555555555';
  const appData = join(dir, 'appdata');
  const brainDir = join(appData, 'brain', convId);
  const repoDir = join(dir, 'repo');
  const settingsDir = join(appData, 'plugin_data', 'vibecraft');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  try {
    const targetFile = join(repoDir, 'helper.js');
    writeFileSync(targetFile, 'export const add = (a, b) => a + b;\n'.repeat(10));

    const env = {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      PLUGIN_DATA: settingsDir,
    };

    const recorded = recordHookEdit({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '新增一个加法工具函数',
      stepIdx: 4,
      toolCall: {
        name: 'write_file',
        args: { Path: targetFile, Content: 'export const add = (a, b) => a + b;\n'.repeat(10) },
      },
      env,
    });
    assert.ok(recorded);
    assert.equal(recorded.files.length, 1);

    const finalized = finalizeHookTurn({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '新增一个加法工具函数',
      env,
    });
    assert.ok(finalized.turn);
    assert.equal(finalized.hasReview, false);

    // Default reviewMode is now manual (non-intrusive); explicitly enable auto-agent to test Stop continuation
    const settingsStore = createSettingsStore({ settingsDir });
    assert.equal(settingsStore.get().reviewMode, 'manual');
    settingsStore.update({ reviewMode: 'auto-agent' });

    // Stop hook should trigger auto-agent review once when auto-agent is enabled
    const stopOut = execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'Stop'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
        lastUserInput: '新增一个加法工具函数',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
      env,
      encoding: 'utf8',
    });
    const stopJson = JSON.parse(stopOut);
    assert.equal(stopJson.decision, 'continue');
    assert.match(stopJson.reason, /VibeCraft:REVIEW_TURN/);

    // Save review via saveTurnReview and confirm Stop hook won't fire again
    saveTurnReview({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      turnKey: finalized.turn.turnKey,
      source: 'agent',
      env,
      review: {
        headline: '新增轻量加法工具函数',
        summary: '只写了一个简洁纯函数，没有过度封装。',
        craftVerdict: {
          status: 'good',
          cohesionScore: 95,
          restraintScore: 98,
          cohesionNote: '单一职责清晰。',
          restraintNote: '无冗余抽象。',
        },
        findings: [],
      },
    });

    const stopAgain = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'Stop'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
        lastUserInput: '新增一个加法工具函数',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(stopAgain, {});

    // Stop hook should have synced the native Artifact markdown + userFacing metadata below Task Progress
    const artifactMd = readFileSync(join(brainDir, ARTIFACT_FILENAME), 'utf8');
    const artifactMeta = JSON.parse(readFileSync(join(brainDir, `${ARTIFACT_FILENAME}.metadata.json`), 'utf8'));
    assert.match(artifactMd, /新增轻量加法工具函数/);
    assert.match(artifactMeta.summary, /复用 95 \/ 克制 98/);
    assert.equal(artifactMeta.userFacing, true);

    // PostInvocation hook should inject a zero-token inline user_markdown card once per saved review
    const postOut = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PostInvocation'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(postOut.injectSteps?.length, 1);
    assert.equal(postOut.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(postOut.injectSteps[0].systemMessage.metadata.user_markdown, /新增轻量加法工具函数/);

    // Calling PostInvocation again for the same review must NOT spam duplicate inline cards
    const postAgain = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PostInvocation'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(postAgain, {});

    const timeline = loadConversationTimeline({ conversationId: convId, workspaceRoot: '', artifactDirectoryPath: brainDir, env });
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.workspaceRoot, repoDir, 'loadConversationTimeline should infer persisted workspaceRoot');
    assert.equal(timeline.turns[0].review.headline, '新增轻量加法工具函数');

    // PreInvocation must stay silent on casual chat and inject only on explicit Turn Lens / audit intents
    const preCasual = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PreInvocation'], {
      input: JSON.stringify({ conversationId: convId, invocationNum: 1, lastUserInput: '你好，今天天气怎么样' }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(preCasual, {});

    const preExplicit = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PreInvocation'], {
      input: JSON.stringify({ conversationId: convId, invocationNum: 1, lastUserInput: '在右栏打开 VibeCraft 改动解释' }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(preExplicit.injectSteps?.length, 1);
    assert.match(preExplicit.injectSteps[0].systemMessage.systemMessage, new RegExp(convId));

    // SessionStart should persist workspaceRoot for a brand-new 0-edit conversation
    const freshConvId = '33333333-4444-5555-6666-777777777777';
    const freshBrain = join(appData, 'brain', freshConvId);
    mkdirSync(freshBrain, { recursive: true });
    execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'SessionStart'], {
      input: JSON.stringify({ conversationId: freshConvId, artifactDirectoryPath: freshBrain, workspacePaths: [repoDir] }),
      env,
      encoding: 'utf8',
    });
    const freshTimeline = loadConversationTimeline({ conversationId: freshConvId, artifactDirectoryPath: freshBrain, env });
    assert.equal(freshTimeline.workspaceRoot, repoDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings validation and BYOK reviewer normalize structured output', async () => {
  const dir = makeTempDir();
  try {
    assert.throws(() => validateBaseUrl('http://example.com/v1'));
    assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');

    const store = createSettingsStore({ settingsDir: dir });
    const updated = store.update({
      reviewMode: 'byok-silent',
      aiProvider: 'openai',
      aiBaseUrl: 'http://127.0.0.1:11434/v1',
      aiModel: 'qwen2.5-coder',
      aiApiKey: 'sk-secret-1234567890',
    });
    assert.equal(updated.hasApiKey, true);
    assert.equal(updated.aiApiKey, undefined);
    assert.equal(updated.byokReady, true);

    const mockTurn = {
      turnKey: 'turn-1',
      turnIndex: 1,
      userPrompt: '抽出公共请求函数',
      assistantSummary: '抽离了 fetchJson。',
      files: [{ relPath: 'lib/net.mjs', action: 'edit', addedLines: 12, removedLines: 8, diffPreview: '+export function fetchJson() {}' }],
      totalAdded: 12,
      totalRemoved: 8,
      staticAnalysis: { status: 'good', cohesionScore: 90, restraintScore: 92, cohesionNote: '好', restraintNote: '克制', findings: [] },
    };

    const fallback = buildLocalFallbackReview(mockTurn);
    assert.ok(fallback.headline.length > 0);

    const normalized = normalizeReviewPayload({
      headline: '抽离公共网络请求函数',
      summary: '合并重复 fetch 代码。',
      craftVerdict: { status: 'good', cohesionScore: 140, restraintScore: -10 },
      findings: [{ axis: 'duplication', severity: 'low', title: '小建议', file: 'lib/net.mjs' }],
    }, mockTurn);
    assert.equal(normalized.craftVerdict.cohesionScore, 100);
    assert.equal(normalized.craftVerdict.restraintScore, 0);

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: '```json\n{"headline":"精简网络层","summary":"去除了重复错误处理。","craftVerdict":{"status":"good","cohesionScore":92,"restraintScore":95,"cohesionNote":"复用良好","restraintNote":"没有多余包装"},"changeHighlights":[{"title":"统一请求函数","why":"消除三处重复","files":["lib/net.mjs"]}],"fileNotes":{"lib/net.mjs":"新增 fetchJson"},"findings":[]}\n```',
          },
        }],
      }),
    });

    const aiRes = await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: fakeFetch,
    });
    assert.equal(aiRes.headline, '精简网络层');
    assert.equal(aiRes.craftVerdict.restraintScore, 95);

    // Switching endpoint origin without supplying a new key must clear old API key (P1 #2)
    const switched = store.update({ aiProvider: 'gemini', aiBaseUrl: '' });
    assert.equal(switched.hasApiKey, false);
    assert.equal(switched.apiKeyClearedDueToEndpointChange, true);

    // Gemini key must travel via x-goog-api-key header, NOT URL query string (P2 #8)
    let capturedUrl = '';
    let capturedHeaders = {};
    store.update({ aiProvider: 'gemini', aiApiKey: 'gem-secret-key' });
    await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: async (url, opts) => {
        capturedUrl = String(url);
        capturedHeaders = opts.headers;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ headline: 'ok', summary: 'ok' }) }] } }],
          }),
        };
      },
    });
    assert.ok(!capturedUrl.includes('gem-secret-key'), 'Gemini API key must not be in URL');
    assert.equal(capturedHeaders['x-goog-api-key'], 'gem-secret-key');

    // OpenAI baseUrl already ending in /chat/completions must not double-append (P2 #8)
    store.update({ aiProvider: 'openai', aiBaseUrl: 'http://127.0.0.1:11434/v1/chat/completions', aiApiKey: 'local-key' });
    await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return fakeFetch();
      },
    });
    assert.equal(capturedUrl, 'http://127.0.0.1:11434/v1/chat/completions');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 installer refuses unsafe targets and installs cleanly into safe target', () => {
  const dir = makeTempDir('vibecraft-inst-');
  try {
    assert.throws(() => assertSafeTargetDir(PLUGIN_ROOT), /source repository/i);
    assert.throws(() => assertSafeTargetDir(join(PLUGIN_ROOT, '..')), /source repository/i);

    const foreign = join(dir, 'foreign-dir');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'notes.txt'), 'keep me');
    assert.throws(() => assertSafeTargetDir(foreign), /unrecognized non-empty directory/i);

    const safeTarget = join(dir, 'plugins', 'vibecraft');
    const msg = runInstaller({ argv: [], targetDir: safeTarget });
    assert.match(msg, /Installed VibeCraft/);
    const unMsg = runInstaller({ argv: ['--uninstall'], targetDir: safeTarget });
    assert.match(unMsg, /Uninstalled VibeCraft/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1/P2 craft-analyzer ignores untouched legacy functions, chained calls, and multi-impl abstractions', () => {
  const dir = makeTempDir('vibecraft-craft-');
  try {
    assert.equal(isAnalyzableCodeFile('src/app.ts'), true);
    assert.equal(isAnalyzableCodeFile('README.md'), false);
    assert.equal(isAnalyzableCodeFile('tests/app.test.mjs'), false);

    // File with an untouched 85-line legacy function + a 1-line comment edit at top
    const legacyLines = [
      '// touched comment line',
      'export function legacyBig() {',
      ...Array.from({ length: 82 }, (_, i) => `  const v${i} = ${i};`),
      '  return v0;',
      '}',
      'export function formatCell(v) {',
      '  return String(v).replace(/a/g, "b").trim();',
      '}',
      'abstract class BaseAdapter {}',
      'class FooAdapter extends BaseAdapter {}',
      'class BarAdapter extends BaseAdapter {}',
    ];
    const file = join(dir, 'sample.js');
    writeFileSync(file, legacyLines.join('\n') + '\n');

    const analysis = analyzeTurnCraft({
      workspaceRoot: dir,
      preferRecordedDiff: true,
      files: [{
        path: file,
        relPath: 'sample.js',
        action: 'edit',
        addedLines: 1,
        removedLines: 0,
        diffPreview: '@@ -1,1 +1,1 @@\n+// touched comment line',
        snippets: [{ targetSnippet: '', replacementSnippet: '// touched comment line' }],
      }],
    });

    assert.equal(analysis.findings.some((f) => f.title === '函数过长或嵌套过深'), false, 'untouched legacy function must not be penalized');
    assert.equal(analysis.findings.some((f) => f.title === '仅转发调用的包装函数'), false, 'chained call must not trigger wrapper warning');
    assert.equal(analysis.findings.some((f) => f.title === '抽象层缺少多个具体实现'), false, 'multi-impl abstraction must not trigger warning');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 failed edits do not resurrect from transcript and invalid turnKey is rejected', () => {
  const dir = makeTempDir('vibecraft-store-');
  const convId = '22222222-3333-4444-5555-666666666666';
  const appData = join(dir, 'appdata');
  const brainDir = join(appData, 'brain', convId);
  const logsDir = join(brainDir, '.system_generated', 'logs');
  const repoDir = join(dir, 'repo');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  try {
    const env = { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'plugin_data', 'vibecraft') };
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    writeFileSync(transcriptFile, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-12T01:00:00Z', content: '<USER_REQUEST>改一个不存在的块</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:05Z',
        content: '编辑失败了',
        tool_calls: [{ name: 'edit_file', args: { Path: join(repoDir, 'ghost.js'), Target: 'old\n', Replacement: 'new\n'.repeat(10) } }],
      }),
    ].join('\n') + '\n');

    // Hook observed that this edit FAILED
    recordHookEdit({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '改一个不存在的块',
      error: 'Target text not found',
      toolCall: { name: 'edit_file', args: { Path: join(repoDir, 'ghost.js'), Target: 'old\n', Replacement: 'new\n'.repeat(10) } },
      env,
    });

    const timeline = loadConversationTimeline({ conversationId: convId, workspaceRoot: repoDir, artifactDirectoryPath: brainDir, env });
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.turns[0].files.length, 0, 'failed edit must not resurrect from transcript');

    assert.throws(() => saveTurnReview({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      turnKey: 'turn-999',
      review: { headline: 'invalid' },
      env,
    }), (err) => err.status === 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit regression: edit_file Edits[], dryRun apply_edits, --link uninstall, regex comments, and hook-mode line scoping', () => {
  // 1. edit_file Edits[] & apply_edits dryRun / JSON string edits
  const multi = extractToolEdits({
    name: 'edit_file',
    args: {
      Path: '/repo/src/m.js',
      Edits: [
        { Target: 'a = 1;\n', Replacement: 'a = 2;\n' },
        { Target: 'b = 1;\n', Replacement: 'b = 2;\n' },
      ],
    },
  }, '/repo');
  assert.equal(multi.length, 2);
  assert.equal(isEditToolCall({ name: 'mcp_agy-fast_fast_apply_edits', args: { dryRun: true, edits: [] } }), false);
  assert.deepEqual(extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: { dryRun: true, edits: [{ path: 'src/a.js', create: 'x' }] },
  }, '/repo'), []);
  const strEdits = extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: { edits: JSON.stringify([{ path: 'src/s.js', create: 'export const s = 1;\n' }]) },
  }, '/repo');
  assert.equal(strEdits.length, 1);

  // 2. isPathInside handles ..tmp prefix cleanly & --link can uninstall/reinstall
  const dir = makeTempDir('vibecraft-audit-');
  try {
    const repo = join(dir, 'repo');
    const home = join(dir, 'home');
    const target = join(home, '.gemini', 'config', 'plugins', 'vibecraft');
    mkdirSync(repo, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(repo, 'plugin.json'), JSON.stringify({ name: 'vibecraft', version: '0.2.0' }));
    assert.equal(isPathInside(repo, join(repo, '..tmp')), true);
    assert.throws(() => assertSafeTargetDir(join(repo, '..tmp'), { repoRoot: repo, home }), /source repository/);

    if (process.platform !== 'win32') {
      assert.match(runInstaller({ argv: ['--link'], targetDir: target, repoRoot: repo, home }), /Linked/);
      assert.match(runInstaller({ argv: ['--link'], targetDir: target, repoRoot: repo, home }), /Linked/);
      assert.match(runInstaller({ argv: ['--uninstall'], targetDir: target, repoRoot: repo, home }), /Uninstalled/);
    }

    // 3. Hook-mode diff without @@ header locates snippet lines & skips untouched legacy functions + regex literals
    const codeFile = join(repo, 'regex.js');
    const legacyLines = [
      'export function legacyGiant(x) {',
      '  const urlRe = /^file:\\/\\//i;',
      '  const slashRe = /(?![/*])/;',
      ...Array.from({ length: 80 }, (_, idx) => `  const v${idx} = x + ${idx};`),
      '  return v0;',
      '}',
      'export function smallEdited(y) {',
      '  const updated = y + 42;',
      '  return updated;',
      '}',
    ];
    writeFileSync(codeFile, legacyLines.join('\n') + '\n');
    const scoped = analyzeTurnCraft({
      workspaceRoot: repo,
      preferRecordedDiff: true,
      files: [{
        path: codeFile,
        relPath: 'regex.js',
        action: 'edit',
        addedLines: 2,
        removedLines: 1,
        diffPreview: '-  return y;\n+  const updated = y + 42;\n+  return updated;\n+}',
        snippets: [{ targetSnippet: '  return y;', replacementSnippet: '  const updated = y + 42;\n  return updated;' }],
      }],
    });
    assert.equal(scoped.findings.length, 0, 'untouched giant legacy function with regex literals must not be blamed');

    // Pure deletion edit should not blame whole file
    const delOnly = analyzeTurnCraft({
      workspaceRoot: repo,
      preferRecordedDiff: true,
      files: [{
        path: codeFile,
        relPath: 'regex.js',
        action: 'edit',
        addedLines: 0,
        removedLines: 2,
        diffPreview: '-  const dead = 1;',
        snippets: [{ targetSnippet: '  const dead = 1;', replacementSnippet: '' }],
      }],
    });
    assert.equal(delOnly.findings.length, 0, 'pure deletion must not flag untouched functions');

    // 4. validateBaseUrl rejects query/hash consistently
    assert.throws(() => validateBaseUrl('https://api.openai.com/v1?key=abc'), /查询参数/);
    assert.throws(() => validateBaseUrl('https://api.openai.com/v1#frag'), /锚点/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft-analyzer expanded rules detect diverse smells and prevent one rule from crowding out others', () => {
  const dir = makeTempDir('vibecraft-rules-');
  try {
    const sample = join(dir, 'smells.js');
    writeFileSync(sample, [
      'export async function loadData(a, b, c, d, e, f) {',
      '  const raw = readFileSync(a, "utf8");',
      '  const msg1 = "https://api.example.com/v1/orders";',
      '  const msg2 = "https://api.example.com/v1/orders";',
      '  const msg3 = "https://api.example.com/v1/orders";',
      '  try { JSON.parse(raw); } catch (err) {}',
      '  el.innerHTML = raw;',
      '  const label = a ? (b ? "x" : "y") : "z";',
      '  if (a && b && c && d && e) return label;',
      '  if (a === 1) return msg1;',
      '  else if (a === 2) return msg2;',
      '  else if (a === 3) return msg3;',
      '  else if (a === 4) return "d";',
      '  else if (a === 5) return "e";',
      '  // TODO: clean up later',
      '}',
      'export class StatelessHelper {',
      '  format(x) { return String(x).trim(); }',
      '}',
    ].join('\n') + '\n');

    const res = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [{ path: sample, relPath: 'smells.js', action: 'create', addedLines: 19, removedLines: 0 }],
    });
    const titles = new Set(res.findings.map(f => f.title));
    assert.ok(titles.has('函数位置参数过多'), `missing param count rule: ${[...titles]}`);
    assert.ok(titles.has('异步函数中混用同步阻塞调用'), `missing async sync-io rule: ${[...titles]}`);
    assert.ok(titles.has('空 catch 块静默吞掉异常'), `missing empty catch rule: ${[...titles]}`);
    assert.ok(titles.has('高危动态执行或原生 HTML 注入'), `missing innerHTML rule: ${[...titles]}`);
    assert.ok(titles.has('长条件分支链'), `missing else-if chain rule: ${[...titles]}`);
    assert.ok(titles.has('重复硬编码字面量'), `missing duplicate literal rule: ${[...titles]}`);
    assert.ok(titles.has('无状态单方法空壳类'), `missing stateless wrapper class rule: ${[...titles]}`);
    assert.ok(titles.has('存在未收口的 TODO / FIXME 标记'), `missing TODO rule: ${[...titles]}`);
    assert.ok(titles.has('单行条件判断过于复杂') || titles.has('嵌套三元表达式影响可读性'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all unique findings affect saturated scores independently of unrelated files', () => {
  const files = Array.from({ length: 16 }, (_, i) => ({
    path: `module${i}.js`, snippets: [`function sum${i}(a,b,c,d,e,f) { return a+b+c+d+e+f; }`],
  }));
  const analyze = files => analyzeTurnCraft({ files, recordedOnly: true });
  const single = analyze([files[0], files[0]]);
  assert.equal(single.totalFindings, 1);
  assert.equal(single.restraintScore, 91);
  const finding = single.findings[0];
  for (const part of [finding.title, finding.explanation, finding.suggestion, '保持对外行为与接口不变']) {
    assert.ok(finding.refactorPrompt.includes(part));
  }
  const all = analyze(files);
  assert.equal(all.totalFindings, 16);
  assert.equal(all.findings.length, 12);
  assert.equal(all.restraintScore, Math.round(100 - 90 * 160 / 250));
  assert.equal(all.status, 'refactor');
  const unrelated = files.map((_, i) => ({ path: `other${i}.js`, snippets: ['const flag = true;'] }));
  assert.equal(analyze([files[0], ...unrelated]).restraintScore, single.restraintScore);
});

test('neutral static reviews preserve null scores and disclose skipped files', () => {
  for (const [path, status, headline] of [['notes.md', 'na', '无适用代码'], ['missing.js', 'incomplete', '未能完成体检']]) {
    const turn = analyzeFiles('', [{ path }], true, 4);
    const review = buildLocalFallbackReview(turn);
    assert.equal(review.headline, headline);
    assert.equal(review.craftVerdict.status, status);
    assert.equal(review.craftVerdict.cohesionScore, null);
    assert.equal(review.craftVerdict.restraintScore, null);
    assert.match(review.summary, /截断 3/);
    assert.match(review.summary, /跳过 1/);
    assert.deepEqual(turn.coverage, {
      totalFiles: 4, loadedFiles: 1, truncatedFiles: 3, candidateCodeFiles: Number(status === 'incomplete'),
      analyzedCodeFiles: 0, skippedNonCodeFiles: Number(status === 'na'),
      skippedUnreadableOrOversizeFiles: Number(status === 'incomplete'),
    });
  }
});

test('workspace previews bound lines and UTF-8 bytes without repeating full diffs', () => {
  const turn = analyzeFiles('', [
    { path: 'one.md', diffText: '+行\n'.repeat(500) },
    { path: 'two.md', diffText: '+' + '行'.repeat(20000) },
  ], true);
  assert.equal(turn.files[0].diffPreview.split('\n').length, 140);
  assert.ok(Buffer.byteLength(turn.files[1].diffPreview) <= 16384);
  assert.ok(!turn.files[1].diffPreview.includes('�'));
  assert.ok(!('enrichedFiles' in turn.staticAnalysis));
  assert.ok(turn.files.every(file => !('diffText' in file)));
});

test('doctor returns readable text and JSON without starting a model', () => {
  const run = (...args) => execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts/doctor.mjs'), ...args], { encoding: 'utf8' });
  const { checks } = JSON.parse(run('--json'));
  for (const name of ['Node.js', 'Git', 'projects.json', 'Codex CLI', 'DevToolsActivePort']) {
    assert.ok(checks.some(check => check.name === name && typeof check.ok === 'boolean'));
  }
  assert.match(run(), /VibeCraft 环境诊断（只读）/);
});

import { realpathSync } from 'node:fs';
import { addCodexProject, listCodexProjects, removeCodexProject, readCodexProjects } from '../lib/codex-projects.mjs';
import { evaluateInlineCardInjection, getSessionMuted, setSessionMuted } from '../lib/review-presenter.mjs';
import { parseStreamStage, reviewWorkspace } from '../scripts/overview-review.mjs';
import { buildAuditFixPrompt } from '../lib/workspace-review-task.mjs';

test('project registry handles duplicate names, BOM and CLI cwd defaults', t => {
  const home = makeTempDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = join(home, 'a', 'demo');
  const b = join(home, 'b', 'demo');
  for (const dir of [a, b]) mkdirSync(dir, { recursive: true });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'codex-project.mjs'), ...args, '--json'],
    { cwd: a, env: { ...process.env, VIBECRAFT_CODEX_HOME: home }, encoding: 'utf8' }));
  assert.equal(cli('add').added, true);
  assert.equal(addCodexProject(a, home).added, false);
  assert.deepEqual(addCodexProject(b, home).duplicateNames, ['demo']);
  assert.deepEqual(cli('list').entries.map(e => e.duplicate), [true, true]);
  assert.equal(removeCodexProject(b, home).removed, true);
  assert.equal(listCodexProjects(home).entries[0].duplicate, false);
  assert.deepEqual(cli('remove').paths, []);
  writeFileSync(join(home, 'projects.json'), '\uFEFF' + JSON.stringify([a, a]));
  assert.deepEqual(readCodexProjects(home).paths, [a]);
});

test('session mute suppresses inline reviews without changing settings', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conversationId = '11111111-2222-3333-4444-555555555555';
  const context = { conversationId, artifactDirectoryPath: join(dir, 'brain', conversationId),
    env: { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: join(dir, 'plugin_data', 'vibecraft') } };
  mkdirSync(context.artifactDirectoryPath, { recursive: true });
  const settings = Object.freeze({ inlineSummaryCard: true });
  const turn = { turnKey: 'one', files: [{ path: 'main.js' }], review: { updatedAt: 1, headline: 'OK', findings: [] } };
  const inject = () => evaluateInlineCardInjection({ ...context, settings, timeline: { turns: [turn] } });
  assert.equal(getSessionMuted(context), false);
  setSessionMuted({ ...context, muted: true });
  assert.equal(getSessionMuted(context), true);
  assert.equal(inject(), null);
  setSessionMuted({ ...context, muted: false });
  assert.equal(inject()?.kind, 'ai');
  assert.equal(getSessionMuted(context), false);
  assert.equal(inject(), null);
});

test('audit prompt serializes independently and stages follow stream events only', async () => {
  const build = Function('return (' + buildAuditFixPrompt.toString() + ')')();
  const prompt = build('main.js:42', { mode: 'file', text: 'main.js' });
  assert.match(prompt, /待核实修复指令.*文件、行号.*最小修复.*接口.*main.js:42/s);
  assert.equal(parseStreamStage('reading 50%'), '');
  assert.equal(parseStreamStage('{"status":"SUCCESS"}'), '');
  assert.equal(parseStreamStage('{"display_name":"lint"}'), '正在执行 lint');
  const stages = [];
  const stdout = [{ tool: { name: 'read_file' } }, { step: 'read' }, { tool: 'search' },
    { phase: 'report' }, { result: { status: 'SUCCESS', response: 'OK' } }].map(e => JSON.stringify(e)).join('\n');
  assert.equal(await reviewWorkspace(realpathSync(PLUGIN_ROOT), { mode: 'all' }, async () => ({ stdout }),
    { onStage: stage => stages.push(stage) }), 'OK');
  assert.deepEqual(stages, ['正在读取源码', '正在分析代码', '正在整理报告']);
});

import { groupFindingsByRule } from '../lib/finding-groups.mjs';
import * as ignores from '../lib/ignore-store.mjs';
import { evaluateCrossTurnRecheck } from '../lib/turn-recheck.mjs';
import * as markdown from '../lib/review-presenter.mjs';

test('stable rule fingerprints survive shifts, distinguish occurrences and hide secrets', () => {
  const secret = 'sk-' + 'a'.repeat(25);
  const scan = prefix => analyzeTurnCraft({ fullFile: true, recordedOnly: true,
    files: [{ relPath: './main.js', sourceText: prefix + `const token = "${secret}";\n` + 'debugger;\n'.repeat(15) }] });
  const a = scan(''), b = scan('\n\n');
  assert.deepEqual(a.findingFingerprints, b.findingFingerprints);
  assert.deepEqual(a.fullSourceFiles, ['main.js']);
  assert.equal(a.findings.length, 12);
  assert.ok(a.findingFingerprints.length > 12);
  assert.ok(a.findingFingerprints.some(f => f.endsWith('#2')));
  assert.ok(a.findings.every(f => f.ruleId && !('anchor' in f) && !('anchorHash' in f)));
  assert.ok(a.findings.some(f => /^hardcoded-secret::main\.js::[a-f0-9]{12}$/.test(f.fingerprint)));
  assert.ok(!JSON.stringify([a.findings, a.findingFingerprints]).includes(secret));
  const finding = { ...a.findings[0], peerFile: 'peer.js' };
  const normalized = normalizeReviewPayload({ findings: [finding] }, { files: [] }).findings[0];
  for (const key of ['ruleId', 'fingerprint', 'peerFile']) assert.equal(normalized[key], finding[key]);
});

test('full recheck sees a third repeated literal without scoring or displaying it', () => {
  const repeated = (name, literal) => [`const ${name} = "${literal}";`, `send("${literal}");`, `return "${literal}";`].join('\n');
  const alpha = repeated('alpha', 'first repeated value');
  const beta = repeated('beta', 'second repeated value');
  const gamma = repeated('gamma', 'third repeated value');
  const file = { relPath: './main.js' };
  const scan = sourceText => analyzeTurnCraft({ files: [{ ...file, sourceText }], fullFile: true });
  const previous = { turnKey: 'first', turnIndex: 1, staticAnalysis: scan(gamma) };
  const fingerprint = previous.staticAnalysis.findings.find(f => f.ruleId === 'dup-literal').fingerprint;
  const sourceText = [alpha, beta, gamma].join('\n');
  const analysis = scan(sourceText);
  assert.equal(analysis.findings.filter(f => f.ruleId === 'dup-literal').length, 2);
  assert.ok(!analysis.findings.some(f => f.fingerprint === fingerprint));
  assert.ok(analysis.findingFingerprints.includes(fingerprint));
  assert.equal(analysis.cohesionScore, scan([alpha, beta].join('\n')).cohesionScore);
  const recheck = evaluateCrossTurnRecheck(previous, { files: [{ ...file, sourceText }] });
  assert.equal(recheck.items[0].status, 'still-present');
});

test('repeated literal findings use snippet coordinates when file lines are unknown', () => {
  const snippet = 'const a = "repeated value";\nsend("repeated value");\nreturn "repeated value";';
  const result = analyzeTurnCraft({ files: [{ relPath: 'main.js', snippets: [snippet] }], recordedOnly: true });
  const finding = result.findings.find(f => f.ruleId === 'dup-literal');
  assert.match(finding.explanation, /（片段内第 1、2、3 行，文件行号未知）/);
});

test('serialized grouping ranks by highest severity and preserves first appearance', () => {
  const group = Function('return (' + groupFindingsByRule.toString() + ')')();
  const groups = group([{ ruleId: 'a', severity: 'low' }, { title: 'b', axis: 'x', severity: 'high' },
    { ruleId: 'a', severity: 'high' }, { title: 'b', axis: 'y', severity: 'medium' }]);
  assert.deepEqual(groups.map(g => g.key), ['rule:a', 'title:x:b', 'title:y:b']);
  assert.equal(groups[0].severity, 'high');
  assert.equal(groups[0].count, 2);
});

test('project and turn ignores stay scoped and disclose precedence', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  mkdirSync(root);
  const conversationId = '11111111-2222-3333-4444-555555555555';
  const options = { conversationId, artifactDirectoryPath: join(dir, 'brain', conversationId),
    env: { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: join(dir, 'plugin_data', 'vibecraft') } };
  mkdirSync(options.artifactDirectoryPath, { recursive: true });
  const entry = { fingerprint: 'f', ruleId: 'r', file: 'main.js' };
  assert.throws(() => ignores.addProjectIgnore(root, {}, options));
  ignores.addProjectIgnore(root, entry, options);
  const projectIgnores = ignores.loadProjectIgnores(root, options);
  assert.equal(projectIgnores.length, 1);
  assert.equal(projectIgnores[0].fingerprint, entry.fingerprint);
  assert.equal(projectIgnores[0].ruleId, entry.ruleId);
  assert.equal(projectIgnores[0].file, entry.file);
  assert.ok(typeof projectIgnores[0].createdAt === 'string' && projectIgnores[0].createdAt.length > 0);
  assert.deepEqual(ignores.loadProjectIgnores('', options), []);
  assert.deepEqual(ignores.loadProjectIgnores(dir + '/other', options), []);
  assert.deepEqual((await import('node:fs')).readdirSync(root), []);
  const update = (op, item = entry) => ignores.updateTurnIgnore({ ...options, turnKey: 'one', op, entry: item, fingerprint: item.fingerprint });
  update('ignore');
  update('ignore', { id: 'local' });
  const turnIgnores = ignores.getTurnIgnores(options).one;
  const summary = ignores.applyIgnores([entry, { id: 'local' }, { id: 'keep' }], { projectIgnores, turnIgnores });
  assert.deepEqual(summary.ignoredFindings.map(f => f.ignoreScope), ['project', 'turn']);
  assert.equal(summary.ignoredByProjectCount, 1);
  assert.equal(summary.ignoredByTurnCount, 1);
  assert.deepEqual(summary.activeFindings, [{ id: 'keep' }]);
  update('restore');
  assert.equal(ignores.getTurnIgnores(options).one.length, 1);
  update('restore-all');
  assert.deepEqual(ignores.getTurnIgnores(options), {});
  ignores.removeProjectIgnore(root, 'f', options);
  assert.deepEqual(ignores.loadProjectIgnores(root, options), []);
  ignores.addProjectIgnore(root, entry, options);
  ignores.clearProjectIgnores(root, options);
  assert.deepEqual(ignores.loadProjectIgnores(root, options), []);
});

test('full recheck separates unchanged findings, absent findings and missing evidence', () => {
  const file = { relPath: 'main.js', sourceText: 'debugger;\nconst x = 1;' };
  const previous = { turnKey: 'first', turnIndex: 1, staticAnalysis: analyzeTurnCraft({ files: [file], fullFile: true }) };
  const check = f => evaluateCrossTurnRecheck(previous, { files: [f] });
  assert.equal(check({ ...file, diffText: '@@ -2 +2 @@\n+const x = 1;' }).items[0].status, 'still-present');
  assert.equal(check({ ...file, sourceText: 'const x = 1;' }).items[0].status, 'not-detected');
  assert.equal(check({ ...file, action: 'delete' }).items[0].reason, '该文件本轮已删除');
  assert.equal(check({ relPath: 'main.js' }).items[0].status, 'unverified');
  assert.equal(check({ relPath: 'other.js' }).items[0].reason, '本轮未改动该文件');
  assert.equal(check({ ...file, sourceText: 'x'.repeat(262145) }).items[0].status, 'unverified');
  const turn = { files: [file], turnIndex: 2, ignoreSummary: { ignoredCount: 2 }, recheck: check(file), review: { findings: [] } };
  const inlineMd = markdown.renderInlineReviewMarkdown(turn);
  assert.match(inlineMd, /已忽略 2 条，不计为已解决/);
  assert.doesNotMatch(inlineMd, /未检测到明显的重复堆积或过度设计问题/);
  assert.match(markdown.renderArtifactMarkdown(turn), /上轮复查.*仍存在 1/);
});

test('concurrent project ignore writes preserve all entries and clean up their lock', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  const dataDir = join(dir, 'data');
  const options = { env: { VIBECRAFT_DATA_DIR: dataDir } };
  mkdirSync(root);
  const moduleUrl = new URL('../lib/ignore-store.mjs', import.meta.url).href;
  const script = `
    import { addProjectIgnore } from ${JSON.stringify(moduleUrl)};
    const [root, dataDir, worker] = process.argv.slice(1);
    for (let i = 0; i < 20; i++) {
      addProjectIgnore(root, { fingerprint: worker + '-' + i, ruleId: 'sample', file: 'main.js' },
        { env: { VIBECRAFT_DATA_DIR: dataDir } });
    }
  `;
  const writes = await Promise.allSettled(Array.from({ length: 4 }, (_, worker) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script, root, dataDir, String(worker)],
      { timeout: 10000 }, error => error ? reject(error) : resolve());
  })));
  for (const write of writes) assert.equal(write.status, 'fulfilled', write.reason?.message);
  assert.equal(new Set(ignores.loadProjectIgnores(root, options).map(entry => entry.fingerprint)).size, 80);
  assert.match(readdirSync(join(dataDir, 'ignores')).join(','), /^[a-f0-9]{40}\.json$/);
});

test('inline and artifact output honor turn and project ignores without rescoring', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conversationId = '11111111-2222-3333-4444-555555555555';
  const workspaceRoot = join(dir, 'workspace');
  mkdirSync(workspaceRoot);
  const context = { conversationId, workspaceRoot, artifactDirectoryPath: join(dir, 'brain', conversationId),
    env: { ANTIGRAVITY_APP_DATA_DIR: dir, PLUGIN_DATA: join(dir, 'plugin_data', 'vibecraft') } };
  mkdirSync(context.artifactDirectoryPath, { recursive: true });
  const findings = ['hidden-turn', 'hidden-project', 'visible-item'].map(title => ({ title, fingerprint: title, file: 'main.js', ruleId: 'test' }));
  const turn = { turnKey: 'one', turnIndex: 1, files: [{ path: 'main.js' }],
    review: { updatedAt: 1, headline: 'OK', findings, craftVerdict: { cohesionScore: 72 } } };
  ignores.updateTurnIgnore({ ...context, turnKey: 'one', op: 'ignore', entry: findings[0] });
  ignores.addProjectIgnore(workspaceRoot, findings[1], context);
  const inline = evaluateInlineCardInjection({ ...context, settings: { inlineSummaryCard: true },
    timeline: { workspaceRoot, turns: [turn] } });
  const artifact = markdown.syncTurnReviewArtifact({ ...context, turn });
  for (const body of [inline.markdown, readFileSync(artifact.artifactPath, 'utf8')]) {
    assert.match(body, /已忽略 2 条/);
    assert.match(body, /72/);
    assert.match(body, /visible-item/);
    assert.doesNotMatch(body, /hidden-turn|hidden-project/);
  }
});
