import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asIco, readCodexLogo } from '../scripts/codex-icon.mjs';

test('launcher extracts the Codex PNG and wraps the identical bytes in ICO', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-icon-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'webview.asar');
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000006800000068', 'hex');
  const asset = { offset: '3', size: png.length };
  const json = Buffer.from(JSON.stringify({ files: { assets: { files: {
    'desktop-app-icon.111.png': { offset: '0', size: 3 },
    'codex-app-ga-logo.012abc.png': asset,
  } } } }));
  const header = Buffer.alloc(16);
  header.writeUInt32LE(json.length + 8, 4);
  header.writeUInt32LE(json.length, 12);
  writeFileSync(file, Buffer.concat([header, json, Buffer.alloc(3), png]));
  const logo = readCodexLogo(file);
  assert.deepEqual(logo, png);
  const ico = asIco(logo);
  assert.equal(ico[6], 104);
  assert.equal(ico.readUInt32LE(14), png.length);
  assert.deepEqual(ico.subarray(ico.readUInt32LE(18)), png);
  writeFileSync(file, Buffer.concat([header, json, Buffer.alloc(3 + png.length)]));
  assert.equal(readCodexLogo(file), undefined);
  writeFileSync(file, Buffer.alloc(2));
  assert.throws(() => readCodexLogo(file), /Incomplete/);
});
