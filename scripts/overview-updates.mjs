import { isPathInside } from '../lib/paths.mjs';
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveAgyBinary } from './overview-review.mjs';

const run = promisify(execFile);
const repository = 'https://github.com/congge114/vibecraft.git';
const tagPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const installedRoot = resolve(process.env.VIBECRAFT_INSTALL_DIR || join(homedir(), '.gemini', 'config', 'plugins', 'vibecraft'));

export function windowsAgyBatchInvocation(bin, args, opts) {
  const [, action, stage] = args;
  const stageArgument = '"%VIBECRAFT_AGY_STAGE%"';
  const pluginArgs = action === 'validate' ? `validate ${stageArgument} --strict` : `install ${stageArgument}`;
  return [process.env.ComSpec || 'cmd.exe',
    ['/d', '/v:off', '/s', '/c', `""%VIBECRAFT_AGY_BIN%" plugin ${pluginArgs}"`],
    { ...opts, shell: false, windowsVerbatimArguments: true,
      env: { ...process.env, VIBECRAFT_AGY_BIN: bin, VIBECRAFT_AGY_STAGE: stage } }];
}

function runAgy(command, args, opts) {
  if (command === run && process.platform === 'win32') {
    const bin = resolveAgyBinary();
    if (/\.(?:cmd|bat)$/i.test(bin)) return command(...windowsAgyBatchInvocation(bin, args, opts));
    return command(bin, args, opts);
  }
  return command('agy', args, opts);
}

function compareVersions(left, right) {
  const a = left.match(tagPattern).slice(1).map(BigInt);
  const b = right.match(tagPattern).slice(1).map(BigInt);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function checkedVersion(manifest) {
  if (manifest.name !== 'vibecraft' || !tagPattern.test(manifest.version)) {
    throw new Error('VibeCraft 插件清单中的名称或版本无效。');
  }
  return manifest.version;
}

async function installedVersion(target) {
  const path = join(target, 'plugin.json');
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      throw new Error('当前插件通过开发软链接安装，请在源码目录更新。');
    }
    return checkedVersion(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function checkOverviewUpdate({ command = run, target = installedRoot } = {}) {
  const installed = await installedVersion(target);
  const { stdout } = await command('git', ['ls-remote', '--tags', '--refs', repository], { timeout: 12000 });
  const releases = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{40})\trefs\/tags\/(.+)$/);
    if (match && tagPattern.test(match[2])) releases.push({ commit: match[1], tag: match[2] });
  }
  const latest = releases.sort((a, b) => compareVersions(b.tag, a.tag))[0];
  if (!latest) return { message: '更新仓库还没有发布版本。' };
  if (installed && compareVersions(latest.tag, installed) <= 0) {
    return { message: `已是最新版本（v${installed.replace(/^v/, '')}）。` };
  }
  return { release: latest, message: `发现版本 ${latest.tag}。` };
}

async function copyCodexRuntime(stage, target, version) {
  const parts = ['plugin.json', 'package.json', 'lib', 'scripts'];
  await mkdir(dirname(target), { recursive: true });
  const temp = await mkdtemp(join(dirname(target), '.vibecraft-runtime-'));
  const next = join(temp, 'next'), backup = join(temp, 'previous');
  let keepBackup = false;
  try {
    await mkdir(next);
    const existing = await readdir(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    // Preserve files outside the four managed paths, including local settings.
    for (const name of [...parts, ...(existing || []).filter(name => !parts.includes(name))]) {
      const managed = parts.includes(name);
      await cp(join(managed ? stage : target, name), join(next, name), {
        recursive: true, verbatimSymlinks: true,
        filter: async path => {
          if (managed && (await lstat(path)).isSymbolicLink()) throw new Error('运行时不能包含软链接。');
          return true;
        },
      });
    }
    const pkg = JSON.parse(await readFile(join(next, 'package.json'), 'utf8'));
    if (checkedVersion(pkg) !== version || await installedVersion(next) !== version) throw new Error('运行时版本不一致。');
    // Check entry points and their static local imports without executing downloaded code.
    const required = new Set(['scripts/codex-daily.mjs', 'scripts/codex-project.mjs', 'scripts/codex-overview.mjs',
      'lib/codex-session.mjs', 'lib/codex-workspace-review.mjs', 'scripts/overview-card.js']
      .map(name => join(next, name)));
    if (process.platform === 'win32') {
      required.add(join(next, 'scripts/codex-windows.ps1'));
      required.add(join(next, 'scripts/codex-paths.ps1'));
    }
    for (const path of required) {
      if (!isPathInside(next, path)) throw new Error('运行时引用了目录外的文件。');
      const info = await lstat(path);
      if (!info.isFile() || !info.size) throw new Error('运行时文件无效：' + path);
      const text = await readFile(path, 'utf8');
      for (const match of text.matchAll(/^(?:import|export)\s+(?:[^;'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm)) {
        required.add(resolve(dirname(path), match[1]));
      }
    }
    if (existing) {
      if (process.platform === 'win32' && isPathInside(target, process.cwd(), { allowEqual: true })) {
        process.chdir(dirname(target));
      }
      await rename(target, backup);
    }
    try {
      await rename(next, target);
    } catch (error) {
      if (existing) {
        keepBackup = true;
        try {
          await rename(backup, target);
        } catch (rollback) {
          throw new Error('更新回滚失败，原目录保留在 ' + backup, { cause: rollback });
        }
        keepBackup = false;
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await rm(temp, { recursive: true, force: true });
  }
}

export async function installOverviewUpdate(release, { command = run, target = installedRoot, mode = 'agy' } = {}) {
  const installed = await installedVersion(target);
  if (installed && compareVersions(release.tag, installed) <= 0) return '已是最新版本。';

  const stage = await mkdtemp(join(tmpdir(), 'vibecraft-update-'));
  try {
    await command('git', ['clone', '--quiet', '--depth', '1', '--branch', release.tag, '--', repository, stage], { timeout: 45000 });
    const { stdout: tagRefOut } = await command('git', ['-C', stage, 'rev-parse', `refs/tags/${release.tag}`], { timeout: 5000 });
    if (tagRefOut.trim() !== release.commit) throw new Error('版本标签已变动，请重新检查更新。');
    const { stdout: headOut } = await command('git', ['-C', stage, 'rev-parse', 'HEAD'], { timeout: 5000 });
    const { stdout: tagCommitOut } = await command('git', ['-C', stage, 'rev-parse', `refs/tags/${release.tag}^{commit}`], { timeout: 5000 });
    if (headOut.trim() !== tagCommitOut.trim()) throw new Error('检出提交与发布标签不一致，请重新检查更新。');
    const version = checkedVersion(JSON.parse(await readFile(join(stage, 'plugin.json'), 'utf8')));
    if (compareVersions(version, release.tag) !== 0) throw new Error('插件版本与发布标签不一致。');
    const current = await installedVersion(target);
    if (current && compareVersions(version, current) <= 0) return '已是最新版本。';
    if (mode === 'codex-runtime') {
      await copyCodexRuntime(stage, target, version);
      if (await installedVersion(target) !== version) throw new Error('更新后未检测到新版本，请检查目录权限。');
      return `已更新至 v${version.replace(/^v/, '')}。重启 Codex 总览后生效。`;
    }
    await runAgy(command, ['plugin', 'validate', stage, '--strict'], { timeout: 15000 });
    await runAgy(command, ['plugin', 'install', stage], { timeout: 45000 });
    if (await installedVersion(target) !== version) throw new Error('安装后未检测到新版本，请在 Antigravity 中检查插件状态。');
    return `已安装 v${version.replace(/^v/, '')}。重启 Antigravity 后加载新版本。`;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export function createOverviewUpdater({ target = installedRoot, mode = 'agy', command = run } = {}) {
  const state = { message: '', busy: false, release: null };
  return {
    snapshot() {
      return { message: state.message, busy: state.busy, tag: state.release?.tag };
    },
    async handle(action) {
      const { release } = state;
      if (!action || state.busy || (action !== 'check' && (!release || action !== `install:${release.tag}`))) return;
      Object.assign(state, { busy: true, release: null, message: action === 'check' ? '正在检查更新…' : '正在安装…' });
      try {
        const result = action === 'check'
          ? await checkOverviewUpdate({ command, target })
          : { message: await installOverviewUpdate(release, { command, target, mode }) };
        Object.assign(state, result);
      } catch (error) {
        const commandFailed = error.cmd || error.code === 'ENOENT';
        state.message = commandFailed
          ? (mode === 'codex-runtime' ? '更新失败，请检查网络及 Git 是否可用。' : '更新失败，请检查网络及 Git、agy 命令是否可用。')
          : error.message;
        console.error(error.stderr || error.message);
      } finally {
        state.busy = false;
      }
    },
  };
}
