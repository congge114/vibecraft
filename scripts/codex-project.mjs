#!/usr/bin/env node
import { addCodexProject, listCodexProjects, removeCodexProject } from '../lib/codex-projects.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const [command, dir, ...extra] = args.filter(arg => arg !== '--json');
const usage = '用法：codex-project.mjs add [dir] | list | remove [dir] [--json]\n省略目录时使用当前工作目录。';

function main() {
  if (args.includes('--help') || args.includes('-h')) return console.log(usage);
  if (extra.length || dir?.startsWith('--') || (command === 'list' && dir !== undefined)) throw new Error(usage);
  const path = dir ?? process.cwd();
  let result;
  switch (command) {
    case 'add': result = addCodexProject(path); break;
    case 'remove': result = removeCodexProject(path); break;
    case 'list': result = listCodexProjects(); break;
    default: throw new Error(usage);
  }
  if (json) return console.log(JSON.stringify(result));
  console.log(result.file);
  if (command === 'list') {
    if (!result.entries.length) console.log('尚未登记项目');
    for (const entry of result.entries) {
      console.log(entry.path, entry.exists ? '' : '目录缺失', entry.duplicate ? '目录重名' : '');
    }
  } else if (command === 'add') {
    console.log(result.added ? '已添加' : '已登记', result.path);
    if (result.duplicateNames.length) console.log('目录重名：' + result.duplicateNames.join('、'));
  } else {
    console.log(result.removed ? '已移除' : '未登记', result.path);
  }
}

try { main(); } catch (error) {
  console.error(json ? JSON.stringify({ error: error.message }) : error.message);
  process.exitCode = 1;
}
