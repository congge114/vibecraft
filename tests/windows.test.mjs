import test from 'node:test';
import assert from 'node:assert/strict';
import { isLocalConversationPage } from '../scripts/overview.mjs';
import { windowsTransport } from '../scripts/codex-windows.mjs';

test('AGY accepts loopback HTTP and HTTPS conversation pages only', () => {
  for (const url of ['http://127.0.0.1:55277/c/a?project=b', 'https://localhost/c/a', 'http://[::1]:1234/c/a']) {
    assert.equal(isLocalConversationPage(new URL(url)), true, url);
  }
  for (const url of ['https://example.org/c/a', 'http://localhost.example.org/c/a', 'http://localhost/', 'http://user@localhost/c/a', 'file:///c/a']) {
    assert.equal(isLocalConversationPage(new URL(url)), false, url);
  }
});

test('Windows Codex only connects to page sockets on the specified loopback port', () => {
  assert.throws(() => windowsTransport({}), /codex-windows/);
  const transport = windowsTransport({ VIBECRAFT_CODEX_PORT: '54321', VIBECRAFT_CODEX_PID: process.pid });
  assert.equal(transport.running(), true);
  assert.equal(typeof transport.connect('ws://127.0.0.1:54321/devtools/page/a'), 'function');
  for (const url of ['ws://127.0.0.1:54322/devtools/page/a', 'ws://example.org:54321/devtools/page/a', 'ws://127.0.0.1:54321/devtools/browser/a']) {
    assert.throws(() => transport.connect(url), /窗口地址/);
  }
});
