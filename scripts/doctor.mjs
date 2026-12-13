import { resolveCodexHome, readCodexProjects } from '../lib/codex-projects.mjs';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

const home = homedir();
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const support = join(home, 'Library', 'Application Support');
const config = windows ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
  : mac ? support : process.env.XDG_CONFIG_HOME || join(home, '.config');
const daily = resolveCodexHome();
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}
function exists(path, directory = false) {
  try {
    const info = statSync(path);
    return directory ? info.isDirectory() : info.isFile();
  } catch { return false; }
}
function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return exists(path);
  } catch { return false; }
}

const major = Number(process.versions.node.split('.')[0]);
check('Node.js', major >= 20, process.version + '，基础功能需要 ≥ 20');
check('Node.js 总览', major >= 22, '桌面总览需要 ≥ 22');
const git = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
  encoding: 'utf8', timeout: 3000, windowsHide: true,
});
const repo = git.stdout?.trim() === 'true';
check('Git', repo, repo ? '当前目录在工作区内' : '未找到 Git 或当前目录不在工作区内');
const plugin = join(home, '.gemini', 'config', 'plugins', 'vibecraft', 'plugin.json');
check('Antigravity 插件', exists(plugin), plugin);
const port = process.env.ANTIGRAVITY_CDP_PORT_FILE || join(config, 'Antigravity', 'DevToolsActivePort');
check('DevToolsActivePort', exists(port), port);
const bins = [join(home, '.local', 'bin'), ...(process.env.PATH || '').split(delimiter).filter(Boolean)];
const cli = bins.map(dir => join(dir, windows ? 'codex.exe' : 'codex')).find(executable);
check('Codex CLI', Boolean(cli), cli || '未找到 codex 可执行文件');

const { exists: registered, paths, error: projectError } = readCodexProjects(daily);
if (projectError) check('projects.json', false, '无法读取有效的项目路径列表');
else if (!registered) check('projects.json', false, '未找到项目列表，请运行 npm run codex:project -- add <项目路径>');
else {
  const missing = paths.filter(path => !exists(path, true));
  const names = new Set(paths.map(path => basename(path)));
  const duplicates = paths.length - names.size;
  check('projects.json', !missing.length && !duplicates,
    `已登记 ${paths.length} 个项目，路径缺失 ${missing.length} 个，目录重名 ${duplicates} 个` + (duplicates ? '，请运行 npm run codex:project -- list' : ''));
}
const runtime = join(daily, 'runtime', 'scripts', 'codex-daily.mjs');
check('Codex runtime', exists(runtime), runtime);
if (mac) {
  const candidates = process.env.VIBECRAFT_CODEX_APP
    ? [process.env.VIBECRAFT_CODEX_APP]
    : ['/Applications/Codex.app/Contents/MacOS/Codex', '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'];
  const app = candidates.find(executable);
  check('macOS 启动目标', Boolean(app), app || candidates.join(' 或 '));
  const launchers = [join(home, 'Applications'), '/Applications'].flatMap(dir =>
    ['Codex - VibeCraft.app', 'VibeCraft Codex.app', 'Codex + VibeCraft.app', 'VibeCraft.app'].map(name => join(dir, name)));
  const launcher = launchers.find(path => exists(path, true));
  check('macOS 启动器', Boolean(launcher), launcher || '未找到，可运行 bash scripts/install-codex-macos.sh 安装');
}
const sessions = join(process.env.CODEX_HOME || join(home, '.codex'), 'sessions');
check('Codex sessions', exists(sessions, true), sessions);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ok: checks.every(item => item.ok), checks }, null, 2));
} else {
  console.log('VibeCraft 环境诊断（只读）');
  for (const { name, ok, detail } of checks) console.log(`[${ok ? '正常' : '请检查'}] ${name} · ${detail}`);
}
