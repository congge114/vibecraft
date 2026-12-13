import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, win32 } from 'node:path';
import { writeJsonAtomic } from './paths.mjs';

export function resolveCodexHome(env = process.env, platform = process.platform) {
  if (env.VIBECRAFT_CODEX_HOME) return env.VIBECRAFT_CODEX_HOME;
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(env.USERPROFILE || homedir(), 'AppData', 'Local'), 'VibeCraft');
  return join(env.HOME || homedir(), 'Library', 'Application Support', 'VibeCraft');
}

export function projectsFilePath(home = resolveCodexHome()) {
  return join(home, 'projects.json');
}

export function readCodexProjects(home) {
  const file = projectsFilePath(home);
  const result = { file, paths: [], mtimeMs: 0, exists: false, error: '' };
  try {
    const info = lstatSync(file);
    result.exists = true;
    result.mtimeMs = info.mtimeMs;
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('项目列表必须是 1 MiB 以内的普通文件');
    const paths = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string' && isAbsolute(p))) {
      throw new Error('项目列表必须是绝对路径数组');
    }
    result.paths = [...new Set(paths)];
  } catch (error) {
    if (error.code !== 'ENOENT' || result.exists) result.error = error.message;
  }
  return result;
}

export function groupProjectsByName(paths) {
  const groups = new Map();
  for (const path of new Set(paths)) {
    const name = basename(path);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(path);
  }
  return groups;
}

function load(home) {
  const result = readCodexProjects(home);
  if (result.error) throw new Error(result.error);
  return result;
}

function canonical(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function addCodexProject(targetPath, home) {
  const target = resolve(targetPath);
  if (!statSync(target).isDirectory()) throw new Error('项目路径必须是目录');
  const path = realpathSync(target);
  const { file, paths } = load(home);
  const added = !paths.some(p => p === target || canonical(p) === path);
  if (added) {
    paths.push(path);
    writeJsonAtomic(file, paths);
  }
  const duplicateNames = [...groupProjectsByName(paths)].filter(([, group]) => group.length > 1).map(([name]) => name);
  return { file, path, added, paths, duplicateNames };
}

export function removeCodexProject(targetPath, home) {
  const target = resolve(targetPath);
  const path = canonical(target);
  const { file, paths: previous } = load(home);
  const paths = previous.filter(p => p !== target && canonical(p) !== path);
  const removed = paths.length !== previous.length;
  if (removed) writeJsonAtomic(file, paths);
  return { file, path, removed, paths };
}

export function listCodexProjects(home) {
  const { file, paths } = load(home);
  const groups = groupProjectsByName(paths);
  const entries = paths.map(path => {
    const name = basename(path);
    let exists = false;
    try { exists = statSync(path).isDirectory(); } catch {}
    return { path, name, exists, duplicate: groups.get(name).length > 1 };
  });
  return { file, paths, entries };
}
