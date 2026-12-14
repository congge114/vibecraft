import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import * as paths from './paths.mjs';
import * as settings from './settings.mjs';
import { withConversationStateLock } from './review-store.mjs';

const resolveSettingsDir = paths.resolveSettingsDir ?? settings.resolveSettingsDir;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function canonical(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function projectPath(workspaceRoot, env) {
  if (!nonempty(workspaceRoot)) throw new TypeError('缺少项目目录');
  const root = canonical(workspaceRoot);
  const name = createHash('sha1').update(root).digest('hex') + '.json';
  const file = join(resolveSettingsDir(env), 'ignores', name);
  // Resolve the existing parent even if the ignores directory is new.
  let parent = resolve(file);
  const tail = [];
  for (;;) {
    try {
      const target = join(realpathSync(parent), ...tail);
      if (target === root || paths.isPathInside(root, target)) throw new Error('不能在项目内保存忽略记录');
      return file;
    } catch (error) {
      if (error.code !== 'ENOENT' || parent === dirname(parent)) throw error;
      tail.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
}

function sanitizeEntry(entry, fallbackKey = '') {
  const fingerprint = String(entry?.fingerprint || entry?.id || fallbackKey || '').trim().slice(0, 200);
  return {
    fingerprint,
    ...(nonempty(entry?.ruleId) ? { ruleId: entry.ruleId.trim().slice(0, 80) } : {}),
    ...(nonempty(entry?.file) ? { file: entry.file.trim().slice(0, 500) } : {}),
    ...(nonempty(entry?.lines) ? { lines: entry.lines.trim().slice(0, 64) } : {}),
    ...(nonempty(entry?.title) ? { title: entry.title.trim().slice(0, 200) } : {}),
    createdAt: nonempty(entry?.createdAt) ? entry.createdAt.trim().slice(0, 40) : new Date().toISOString(),
  };
}

export function loadProjectIgnores(workspaceRoot, { env } = {}) {
  if (!nonempty(workspaceRoot)) return [];
  let file;
  try { file = projectPath(workspaceRoot, env); } catch { return []; }
  return readProjectEntries(file);
}

function readProjectEntries(file) {
  const data = paths.readJsonSafe(file, null);
  return Array.isArray(data?.entries) ? data.entries.slice(-200) : [];
}

function updateProject(root, env, update) {
  const file = projectPath(root, env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return paths.withDirLock(file + '.lock', () => {
    const entries = update(readProjectEntries(file));
    paths.writeJsonAtomic(file, { version: 1, entries }, { restrictDir: true });
    return entries;
  });
}

export function addProjectIgnore(workspaceRoot, entry, { env } = {}) {
  if (![entry?.fingerprint, entry?.ruleId, entry?.file].every(nonempty)) throw new TypeError('缺少 fingerprint、ruleId 或 file');
  const clean = sanitizeEntry(entry);
  return updateProject(workspaceRoot, env, entries =>
    [...entries.filter(e => e.fingerprint !== clean.fingerprint), clean].slice(-200));
}

export function removeProjectIgnore(workspaceRoot, fingerprint, { env } = {}) {
  return updateProject(workspaceRoot, env, entries => entries.filter(e => e.fingerprint !== fingerprint));
}

export function clearProjectIgnores(workspaceRoot, { env } = {}) {
  return updateProject(workspaceRoot, env, () => []);
}

function displayPath(options) {
  const dir = paths.resolveConversationStateDir(options.conversationId, options);
  return dir && join(dir, 'display-state.json');
}

export function getTurnIgnores({ conversationId, artifactDirectoryPath, env } = {}) {
  const file = displayPath({ conversationId, artifactDirectoryPath, env });
  return file ? paths.readJsonSafe(file, null)?.ignoredByTurn ?? {} : {};
}

const keyOf = item => typeof item === 'string' ? item : item.fingerprint || item.id;

export function updateTurnIgnore({ conversationId, artifactDirectoryPath, turnKey, op, entry, fingerprint, env } = {}) {
  const options = { conversationId, artifactDirectoryPath, env };
  const key = op === 'ignore' && entry ? keyOf(entry) : fingerprint;
  if (!nonempty(turnKey) || ['__proto__', 'constructor', 'prototype'].includes(turnKey)
      || !['ignore', 'restore', 'restore-all'].includes(op)
      || (op !== 'restore-all' && !nonempty(key))) throw new TypeError('无效的轮次忽略操作');
  return withConversationStateLock(options, () => {
    const file = displayPath(options);
    const state = paths.readJsonSafe(file, null) || { version: 1, inlineShown: {} };
    const map = { ...state.ignoredByTurn };
    const existing = Array.isArray(map[turnKey]) ? map[turnKey] : [];
    const entries = op === 'restore-all' ? [] : existing.filter(item => keyOf(item) !== key);
    if (op === 'ignore') entries.push(sanitizeEntry(entry, key));
    if (entries.length) Object.defineProperty(map, turnKey, { value: entries.slice(-200), enumerable: true, configurable: true, writable: true });
    else delete map[turnKey];
    paths.writeJsonAtomic(file, { ...state, ignoredByTurn: map }, { restrictDir: true });
    return map;
  });
}

export function applyIgnores(findings, { turnIgnores = [], projectIgnores = [] } = {}) {
  const project = new Set(projectIgnores.map(keyOf).filter(Boolean));
  const turn = new Set(turnIgnores.map(keyOf).filter(Boolean));
  const activeFindings = [], ignoredFindings = [];
  let ignoredByProjectCount = 0;
  for (const finding of findings) {
    const key = keyOf(finding);
    const ignoreScope = project.has(key) ? 'project' : turn.has(key) ? 'turn' : '';
    if (!ignoreScope) activeFindings.push(finding);
    else {
      if (ignoreScope === 'project') ignoredByProjectCount++;
      ignoredFindings.push({ ...finding, ignoreScope });
    }
  }
  const ignoredCount = ignoredFindings.length;
  return { activeFindings, ignoredFindings, ignoredCount, ignoredByTurnCount: ignoredCount - ignoredByProjectCount, ignoredByProjectCount };
}
