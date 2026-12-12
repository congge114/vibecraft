import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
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
