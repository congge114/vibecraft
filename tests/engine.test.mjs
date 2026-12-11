import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLUGIN_ROOT } from '../lib/paths.mjs';
import { createSettingsStore, validateBaseUrl } from '../lib/settings.mjs';
import { cleanUserText, extractToolEdits, parseTranscriptTurns } from '../lib/transcript-parser.mjs';
import { analyzeTurnCraft } from '../lib/craft-analyzer.mjs';
import { finalizeHookTurn, loadConversationTimeline, recordHookEdit, saveTurnReview } from '../lib/review-store.mjs';
import { buildLocalFallbackReview, normalizeReviewPayload, requestByokReview } from '../lib/ai-reviewer.mjs';
import { ARTIFACT_FILENAME } from '../lib/review-presenter.mjs';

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

    // Stop hook should trigger auto-agent review once (default mode = auto-agent)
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

    // Stop hook should have synced the native Artifact markdown + metadata below Task Progress
    const artifactMd = readFileSync(join(brainDir, ARTIFACT_FILENAME), 'utf8');
    const artifactMeta = JSON.parse(readFileSync(join(brainDir, `${ARTIFACT_FILENAME}.metadata.json`), 'utf8'));
    assert.match(artifactMd, /新增轻量加法工具函数/);
    assert.match(artifactMeta.summary, /复用 95 \/ 克制 98/);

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

    const timeline = loadConversationTimeline({ conversationId: convId, workspaceRoot: repoDir, artifactDirectoryPath: brainDir, env });
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.turns[0].review.headline, '新增轻量加法工具函数');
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
