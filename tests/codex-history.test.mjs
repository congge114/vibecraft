import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { historyPath, restoreHistory } from '../lib/codex-history.mjs';
import { observeSources } from '../lib/codex-snapshots.mjs';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'vibecraft 历史 '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'project');
  await mkdir(cwd);
  const file = join(cwd, 'main.js');
  await writeFile(file, 'const old = 1;');
  await writeFile(join(cwd, '.env'), 'excluded');
  await writeFile(join(cwd, 'credentials.json'), 'excluded');
  const dir = join(base, 'Application Support', 'VibeCraft', 'history');
  const session = { cwd, id: 'thread-one', turns: [{ key: 'a', index: 1, commits: [], patches: [] }] };
  return { cwd, file, dir, session, path: historyPath(dir, session.id, cwd) };
}

test('separate Node processes restore scores, diff and previous baseline across restarts', async t => {
  const { file, dir, session, path } = await fixture(t);
  const script = [
    'import {sessionTimeline} from ' + JSON.stringify(new URL('../lib/codex-session.mjs', import.meta.url).href),
    'import {buildOverviewPayload} from ' + JSON.stringify(new URL('../scripts/overview.mjs', import.meta.url).href),
    'const timeline = await sessionTimeline(JSON.parse(process.argv[1]), {}, process.argv[2])',
    'console.log(JSON.stringify(timeline.turns.map(t=>buildOverviewPayload(timeline,t.turnKey))))',
  ].join(';\n');
  const restart = () => JSON.parse(execFileSync(process.execPath, [
    '--input-type=module', '-e', script, JSON.stringify(session), dir,
  ], { encoding: 'utf8', windowsHide: true }));
  assert.equal(restart()[0].turnKey, 'snapshot');
  assert.deepEqual([...(await restoreHistory(path)).last.keys()], ['main.js']);
  await writeFile(file, 'const next = 2;');
  const first = restart();
  assert.ok(first[0].files[0].diffLines.includes('-const old = 1;'));
  assert.ok(first[0].turns[0].savedAt > 0);
  const saved = await readFile(path);
  assert.deepEqual(restart(), first);
  assert.deepEqual(await readFile(path), saved);
  await rm(file);
  const second = restart();
  assert.equal(second.length, 2);
  assert.equal(second[1].files[0].action, 'delete');
  assert.ok(second[1].files[0].diffLines.includes('-const next = 2;'));
  assert.deepEqual(restart(), second);
});

test('local history keeps 12 recent changes, isolates threads and does not duplicate repeated samples', async t => {
  const { cwd, file, dir, session, path } = await fixture(t);
  const state = {};
  await observeSources(cwd, session, state, dir);
  for (let index = 1; index <= 14; index++) {
    session.turns = [{ index, key: 'turn-' + index }];
    await writeFile(file, 'let x=' + index);
    await observeSources(cwd, session, state, dir);
    await writeFile(file, 'let y=' + index);
    await observeSources(cwd, session, state, dir);
  }
  const turns = await observeSources(cwd, session, {}, dir);
  assert.equal(turns.length, 12);
  assert.equal(turns[0].turnIndex, 3);
  assert.equal(turns.at(-1).turnIndex, 14);
  assert.match(turns.at(-1).files[0].diffPreview, /-let y=13\n\+let y=14/);
  assert.notEqual(historyPath(dir, session.id, join(cwd, 'different')), path);
  const other = await observeSources(cwd, { ...session, id: 'other' }, {}, dir);
  assert.equal(other[0].turnKey, 'snapshot');
});

test('unreadable archives survive and failed writes retry without losing live edits', async t => {
  const { cwd, file, dir, session, path } = await fixture(t);
  await mkdir(dir, { recursive: true });
  await writeFile(path, 'bad archive');
  const bad = {};
  await observeSources(cwd, session, bad, dir);
  assert.match(bad.warning, /读取失败/);
  assert.equal(await readFile(path, 'utf8'), 'bad archive');
  await rm(path);
  const state = {};
  await observeSources(cwd, session, state, dir);
  await rm(path);
  await mkdir(path);
  await writeFile(file, 'modified');
  assert.equal((await observeSources(cwd, session, state, dir))[0].turnKey, 'a');
  assert.match(state.warning, /写入失败/);
  await rm(path, { recursive: true });
  await observeSources(cwd, session, state, dir);
  assert.equal(state.warning, '');
  assert.equal((await restoreHistory(path)).turns.length, 1);
});
