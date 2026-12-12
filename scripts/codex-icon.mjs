import { openSync, closeSync, readSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';

// Read just the packed Codex PNG. The application archive stays untouched.
export function readCodexLogo(archive) {
  const fd = openSync(archive, 'r');
  function read(offset, length) {
    const bytes = Buffer.alloc(length);
    if (readSync(fd, bytes, 0, length, offset) !== length) throw Error('Incomplete ASAR');
    return bytes;
  }
  try {
    const header = read(0, 16);
    const length = header.readUInt32LE(12);
    if (length > 32 * 1024 * 1024) throw Error('Invalid ASAR header');
    const pending = [JSON.parse(read(16, length).toString())];
    while (pending.length) {
      for (const [name, entry] of Object.entries(pending.pop().files)) {
        if (entry.files) pending.push(entry);
        if (!/^codex-app-ga-logo(?:[.-][\da-f]+)?\.png$/i.test(name) || entry.unpacked) continue;
        const offset = Number(entry.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(entry.size)
            || entry.size < 24 || entry.size > 4 * 1024 * 1024) continue;
        const png = read(8 + header.readUInt32LE(4) + offset, entry.size);
        if (png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
            && png.readUInt32BE(16) === png.readUInt32BE(20) && png.readUInt32BE(16) > 0) return png;
      }
    }
  } finally { closeSync(fd); }
}

export function asIco(png) {
  const entry = Buffer.alloc(22);
  entry.writeUInt16LE(1, 2);
  entry.writeUInt16LE(1, 4);
  entry[6] = entry[7] = Math.min(png.readUInt32BE(16), 256) % 256;
  entry.writeUInt16LE(1, 10);
  entry.writeUInt16LE(32, 12);
  entry.writeUInt32LE(png.length, 14);
  entry.writeUInt32LE(entry.length, 18);
  return Buffer.concat([entry, png]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , resources, output] = process.argv;
  let png;
  for (const file of ['webview.asar', 'app.asar']) {
    try { png = readCodexLogo(join(resources, file)); } catch { /* Varies across desktop builds. */ }
    if (png) break;
  }
  if (png) writeFileSync(output, extname(output) === '.ico' ? asIco(png) : png);
  else process.exitCode = 1;
}
