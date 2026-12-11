import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';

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
