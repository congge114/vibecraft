import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { identifySession, sessionTimeline } from '../lib/codex-session.mjs';
import { buildOverviewPayload } from '../scripts/overview.mjs';
import { codexContextExpression } from '../scripts/overview-card.js';

const id = '01234567-1234-789a-bcde-123456789abc';
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'vc thread-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'workspace');
  const dir = join(base, 'sessions', '2026', '12', '12');
  await mkdir(cwd);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'rollout-time-' + id + '.jsonl');
  const load = async (...events) => {
    const lines = [{ type: 'session_meta', payload: { id, cwd } },
      ...events.map(payload => ({ type: 'event_msg', payload }))];
    await writeFile(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n{');
    return identifySession(id, {}, join(base, 'sessions'));
  };
  return { cwd, load, path, base };
}

test('Codex resolves a unique nested checkout and keeps verified commits after Git is clean', async t => {
  const { cwd, load } = await fixture(t);
  const repo = join(cwd, 'work', '代码 demo');
  await mkdir(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init', '-q');
  await writeFile(join(repo, 'hello.js'), 'const n = 1;\n');
  git('add', '.');
  const output = git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'initial');
  const session = await load({ type: 'item_completed', turn_id: 'one', item: {
    type: 'CommandExecution', command: ['git', 'commit'], exit_code: 0, aggregated_output: output,
  } });
  const state = {};
  const clean = await sessionTimeline(session, state);
  assert.equal(clean.turns[0].turnKey, 'one');
  assert.equal(clean.turns[0].totalAdded, 1);
  const outside = await sessionTimeline({ cwd, turns: [] }, {});
  assert.equal(outside.turns[0].turnKey, 'recent');
  assert.match(outside.turns[0].assistantSummary, /无法确认/);
  await writeFile(join(repo, 'hello.js'), 'const n = 2;\n');
  const live = await sessionTimeline(session, state);
  assert.equal(buildOverviewPayload(live).turnKey, 'workspace');
  assert.ok(buildOverviewPayload(live, 'one').files[0].diffLines.includes('+const n = 1;'));
});

test('non-Git snapshots separate initial files, subsequent edits and previous turns', async t => {
  const { cwd, load } = await fixture(t);
  const path = join(cwd, 'main.js');
  await writeFile(path, 'old');
  await writeFile(join(cwd, '.env'), 'never show');
  const session = await load({ type: 'task_started', turn_id: 'one' });
  const state = {};
  const first = await sessionTimeline(session, state);
  assert.equal(first.turns[0].turnKey, 'snapshot');
  assert.equal(first.turns[0].files.length, 1);
  await writeFile(path, 'new');
  assert.equal((await sessionTimeline(session, state)).turns[0].totalRemoved, 1);
  const second = await load({ type: 'task_started', turn_id: 'one' }, { type: 'task_started', turn_id: 'two' });
  await writeFile(path, 'next');
  const result = await sessionTimeline(second, state);
  assert.deepEqual(result.turns.map(t => t.turnKey), ['one', 'two']);
  assert.match(result.turns[1].files[0].diffPreview, /-new\n\+next/);
});

test('recorded local patches survive restarting, reject outside paths and ignore failed patches', async t => {
  const { cwd, load, path, base } = await fixture(t);
  const session = await load({ type: 'patch_apply_end', turn_id: 'one', success: true,
    changes: { [join(cwd, 'new.py')]: { type: 'add', content: 'print(1)\n' }, '../outside': { type: 'add', content: 'secret' } } },
    { type: 'patch_apply_end', turn_id: 'two', success: false, changes: { 'fail.js': { type: 'add', content: 'bad' } } });
  const result = await sessionTimeline(session, {});
  assert.equal(result.turns.length, 1);
  assert.deepEqual(result.turns[0].files.map(f => f.path), ['new.py']);
  await writeFile(path, JSON.stringify({ type: 'session_meta', payload: { id: 'different', cwd } }));
  assert.equal(await identifySession(id, {}, join(base, 'sessions')), undefined);
  assert.equal(await identifySession('../escape', {}), undefined);
});

test('visible composer ID wins over the sidebar even for identically named threads', () => {
  const panel = { getClientRects: () => [1], checkVisibility: () => true, querySelector: () => null,
    parentElement: { querySelectorAll: () => [{ dataset: { aboveComposerConversationId: id } }] } };
  const read = new Function('document', 'return ' + codexContextExpression);
  assert.deepEqual(read({ querySelectorAll: () => [panel] }), { threadId: id, project: '' });
});

import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { computeWorkspaceFingerprint, evaluateStaleStatus } from '../lib/workspace-review-task.mjs';
import { cancelCodexAudit, refreshAuditStaleness, runCodexAuditIntoState } from '../scripts/codex-workspace-audit.mjs';

function initAuditRepo(cwd) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args],
    { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  return git;
}

test('recent commit analyzes pinned blobs only, including initial and first-parent merge diffs', async t => {
  const { cwd, load } = await fixture(t);
  const git = initAuditRepo(cwd);
  const review = () => loadCodexWorkspaceReview(cwd, undefined, { mode: 'recent-commit' });
  assert.equal((await review()).latestCommit, null);
  const path = join(cwd, 'main.js');
  await writeFile(path, 'export const original = true;\n');
  await writeFile(join(cwd, 'large.js'), 'x'.repeat(256 * 1024 + 1));
  git('add', '.');
  git('commit', '-qm', 'initial');
  const initial = await review();
  assert.equal(initial.latestCommit.isInitial, true);
  assert.equal(initial.turns[0].turnKey, 'recent-commit');
  assert.equal(initial.turns[0].coverage.analyzedCodeFiles, 1);
  assert.match(initial.turns[0].fallbackReview.headline, /仓库首次提交/);
  const timeline = await sessionTimeline(await load(), {});
  assert.equal(timeline.isGitRepo, true);
  assert.deepEqual(timeline.latestCommit, initial.latestCommit);
  assert.equal('parents' in timeline.latestCommit, false);
  await writeFile(path, '');
  await writeFile(join(cwd, 'large.js'), 'const dirtyOnly = true;\n');
  assert.deepEqual(await review(), initial);
  git('restore', '.');
  git('checkout', '-qb', 'topic');
  await writeFile(join(cwd, 'topic.js'), 'const topic = true;\n');
  git('add', '.');
  git('commit', '-qm', 'topic');
  git('checkout', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'merged', 'topic');
  const merge = await review();
  assert.equal(merge.latestCommit.isMerge, true);
  assert.deepEqual(merge.turns[0].files.map(f => f.path), ['topic.js']);
  assert.match(merge.turns[0].fallbackReview.headline, /合并提交，相对第一父提交对比/);
});

test('fingerprints capture repeated edits to dirty files and report unknown outside Git', async t => {
  const { cwd } = await fixture(t);
  const fp = () => computeWorkspaceFingerprint(cwd, { mode: 'all' });
  const outside = await fp();
  assert.equal(evaluateStaleStatus(outside, outside), 'unknown');
  const git = initAuditRepo(cwd);
  const file = join(cwd, 'a.js');
  await writeFile(file, 'original');
  git('add', '.');
  git('commit', '-qm', 'initial');
  await writeFile(file, 'dirty');
  await utimes(file, 1700000000, 1700000000);
  const first = await fp();
  assert.equal(evaluateStaleStatus(first, await fp()), 'fresh');
  await writeFile(file, 'other');
  await utimes(file, 1700000000, 1700000000);
  assert.equal(evaluateStaleStatus(first, await fp()), 'stale');
  await writeFile(file, 'x'.repeat(8 * 1024 * 1024 + 1));
  assert.equal(evaluateStaleStatus(first, await fp()), 'unknown');
  await writeFile(file, 'dirty again');
  assert.equal(evaluateStaleStatus(first, await fp()), 'stale');
});

test('audit cancellation and supersession guard late results and retain three completed reports', async t => {
  const { cwd } = await fixture(t);
  const state = {};
  const request = { mode: 'file', text: 'main.js' };
  await writeFile(join(cwd, request.text), 'first');
  const done = [];
  const run = fn => runCodexAuditIntoState(state, cwd, request, w => done.push(w.report), fn);
  async function pending() {
    let finish;
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const task = run((root, req, command, { signal }) => new Promise(resolve => {
      finish = resolve;
      started(signal);
    }));
    return { signal: await ready, finish, task };
  }
  const cancelled = await pending();
  assert.equal(cancelCodexAudit(state), true);
  assert.equal(cancelled.signal.aborted, true);
  cancelled.finish('cancelled');
  await cancelled.task;
  assert.equal(state.workspace.status, 'cancelled');
  const old = await pending();
  for (const report of ['1', '2', '3', '4']) await run(async () => report);
  old.finish('late');
  await old.task;
  assert.deepEqual(done, ['1', '2', '3', '4']);
  assert.deepEqual(state.auditHistory.map(e => e.report), ['4', '3', '2']);
  assert.equal(state.workspace.report, '4');
  assert.equal(state.workspace.staleStatus, 'fresh');
  await writeFile(join(cwd, request.text), 'second');
  assert.equal(await refreshAuditStaleness(state.workspace), 'stale');
});

import { captureWorkspaceBaseline, loadBaselineDiffReview, BASELINE_LIMITS } from '../lib/workspace-baseline.mjs';
import { readFile as readBaselineFile, symlink as baselineSymlink } from 'node:fs/promises';

test('manual baseline compares dirty content across HEAD movement without changing Git', async t => {
  const { cwd, base } = await fixture(t);
  const run = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const commit = () => run('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'test');
  const snapshot = async () => [run('rev-parse', 'HEAD'), run('stash', 'list'), await readBaselineFile(join(cwd, '.git/index'))];
  run('init', '-q');
  const write = (name, text) => writeFile(join(cwd, name), text);
  await write('main.js', 'initial();\n');
  await write('clean.js', 'old();\n');
  run('add', '.');
  commit();
  await write('main.js', 'dirty();\n');
  await write('same.js', 'same();\n');
  await write('large.js', 'x'.repeat(BASELINE_LIMITS.maxFileBytes + 1));
  await write('binary.js', 'a\0b');
  await writeFile(join(base, 'outside'), 'outside');
  await baselineSymlink(join(base, 'outside'), join(cwd, 'link.js'));
  const initial = await snapshot();
  const baseline = await captureWorkspaceBaseline(cwd);
  assert.deepEqual(await snapshot(), initial);
  assert.equal(baseline.skipped.oversize, 1);
  assert.equal(baseline.skipped.binary, 1);
  assert.equal(baseline.skipped.unreadable, 1);
  await write('clean.js', 'changed();\n');
  run('add', 'clean.js');
  commit();
  await write('main.js', 'debugger;\n');
  const before = await snapshot();
  const review = await loadBaselineDiffReview(baseline);
  assert.equal(review.reviewMode, 'since-baseline');
  assert.equal(review.baselineMeta.skipped.total, 3);
  const turn = review.turns[0];
  assert.deepEqual(turn.files.map(f => f.path).sort(), ['clean.js', 'main.js']);
  assert.match(turn.files.find(f => f.path === 'main.js').diffPreview, /-dirty\(\);/);
  assert.ok(turn.staticAnalysis.findings.some(f => f.ruleId === 'leftover-debugger'));
  assert.equal((await loadBaselineDiffReview(baseline, review.etag)).unchanged, true);
  assert.deepEqual(await snapshot(), before);
});

test('unsampled files survive a snapshot restart and confirmed deletion is still detected', async t => {
  const { cwd, load, base } = await fixture(t);
  const session = await load({ type: 'task_started', turn_id: 'one' });
  const file = join(cwd, 'main.js');
  const state = {};
  await writeFile(file, 'old');
  await sessionTimeline(session, state, base);
  await writeFile(file, 'x'.repeat(128 * 1024 + 1));
  assert.equal((await sessionTimeline(session, state, base)).turns[0].turnKey, 'snapshot');
  const restarted = {};
  await sessionTimeline(session, restarted, base);
  await writeFile(file, 'new');
  const read = async () => (await sessionTimeline(session, restarted, base)).turns.at(-1).files[0];
  assert.equal((await read()).action, 'edit');
  await rm(file);
  assert.equal((await read()).action, 'delete');
});

test('recorded hunks preserve each change and map findings to file lines', async t => {
  const { cwd, load } = await fixture(t);
  const patch = unified_diff => ({ type: 'patch_apply_end', turn_id: 'one', success: true,
    changes: { 'main.js': { type: 'update', unified_diff } } });
  const session = await load(patch('@@ -20,1 +20,2 @@\n const ok = 1;\n+debugger;'),
    patch('@@ -84 +85 @@\n-old\n+// TODO: finish'));
  const turn = (await sessionTimeline(session, {})).turns[0];
  assert.equal(turn.totalAdded, 2);
  assert.equal(turn.totalRemoved, 1);
  assert.match(turn.files[0].diffPreview, /debugger;[\s\S]*TODO/);
  assert.deepEqual(turn.staticAnalysis.findings.map(f => f.lines).sort(), ['21', '85']);
});

test('adjacent commits in one turn report the net diff from the first parent', async t => {
  const { cwd, load } = await fixture(t);
  const git = initAuditRepo(cwd);
  const events = [];
  for (const content of ['first\nold\n', 'first\nnew\n']) {
    await writeFile(join(cwd, 'x.js'), content);
    git('add', '.');
    events.push({ type: 'exec_command_end', turn_id: 'one', exit_code: 0, command: 'git commit',
      aggregated_output: git('commit', '-m', 'change') });
  }
  const turn = (await sessionTimeline(await load(...events), {})).turns[0];
  assert.equal(turn.totalAdded, 2);
  assert.equal(turn.totalRemoved, 0);
  assert.match(turn.files[0].diffPreview, /\+first\n\+new/);
});

test('a same-turn commit replaces the patch diff for an edited file', async t => {
  const { cwd, load } = await fixture(t);
  const git = initAuditRepo(cwd);
  const path = join(cwd, 'main.js');
  const before = ['const old = true;', 'export default old;'];
  const after = ['const input = readInput();', 'const normalized = input.trim();', 'const fields = normalized.split(",");',
    'const count = fields.length;', 'const report = { count, fields };', 'export default report;'];
  await writeFile(path, before.join('\n') + '\n');
  git('add', 'main.js');
  git('commit', '-qm', 'initial');
  await writeFile(path, after.join('\n') + '\n');
  const patch = { type: 'patch_apply_end', turn_id: 'one', success: true, changes: {
    'main.js': { type: 'update', unified_diff: ['@@ -1,2 +1,6 @@ recorded edit', ...before.map(line => '-' + line),
      ...after.map(line => '+' + line)].join('\n') },
  } };
  git('add', 'main.js');
  const commit = { type: 'exec_command_end', turn_id: 'one', exit_code: 0, command: 'git commit',
    aggregated_output: git('commit', '-m', 'replace old implementation') };
  const turn = (await sessionTimeline(await load(patch, commit), {})).turns[0];
  assert.deepEqual([turn.totalAdded, turn.totalRemoved], [6, 2]);
  assert.equal(turn.staticAnalysis.findings.filter(finding => finding.ruleId === 'dup-block').length, 0);
});

test('a clean CRLF checkout reports a one-line edit against its LF baseline blob', async t => {
  const { cwd } = await fixture(t);
  const git = initAuditRepo(cwd);
  git('config', 'core.autocrlf', 'true');
  const path = join(cwd, 'main.js');
  await writeFile(path, 'const first = 1;\r\nconst middle = 2;\r\nconst last = 3;\r\n');
  git('add', 'main.js');
  git('commit', '-qm', 'initial');
  const baseline = await captureWorkspaceBaseline(cwd);
  assert.equal(baseline.dirtyFiles.size, 0);
  await writeFile(path, 'const first = 1;\r\nconst middle = 42;\r\nconst last = 3;\r\n');
  const [turn] = (await loadBaselineDiffReview(baseline)).turns;
  assert.deepEqual([turn.totalAdded, turn.totalRemoved], [1, 1]);
  assert.match(turn.files[0].diffPreview, /-const middle = 2;\n\+const middle = 42;/);
});
