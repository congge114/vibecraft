import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const maxBytes = 32 * 1024 * 1024;

export function historyPath(dir, id, root) {
  if (!dir || !id) return;
  const key = createHash('sha256').update(JSON.stringify([id, root])).digest('hex');
  return join(dir, key + '.json.gz');
}

export async function restoreHistory(path) {
  const raw = await readFile(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!raw) return;
  const data = JSON.parse(await decompress(raw, { maxOutputLength: maxBytes }));
  if (data.version !== 1 || !Array.isArray(data.last) || data.last.length > 100 ||
      !data.last.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string')) ||
      !Array.isArray(data.turns) || data.turns.length > 12 ||
      !data.turns.every(t => typeof t?.turnKey === 'string' && Array.isArray(t.files)
        && t.files.every(f => typeof f?.path === 'string' && typeof f.diffPreview === 'string'))) {
    throw Error('Invalid VibeCraft history');
  }
  return { last: new Map(data.last), turns: data.turns };
}

export async function saveHistory(path, last, turns) {
  // Store a single baseline plus the displayed reviews. Do not duplicate the full source in enrichedFiles.
  const records = turns.map(({ staticAnalysis, files, ...turn }) => {
    const { enrichedFiles, ...scores } = staticAnalysis;
    return { ...turn, staticAnalysis: scores, files: files.map(file => ({
      path: file.path, action: file.action, addedLines: file.addedLines, removedLines: file.removedLines,
      diffPreview: (file.diffPreview || '').split('\n', 35).map(line => line.slice(0, 160)).join('\n'),
    })) };
  });
  const payload = { version: 1, last: [...last], turns: records };
  let text = JSON.stringify(payload);
  while (Buffer.byteLength(text) > maxBytes && records.length > 1) {
    records.shift();
    text = JSON.stringify(payload);
  }
  if (Buffer.byteLength(text) > maxBytes) throw Error('History size limit');
  const data = await compress(text);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}
