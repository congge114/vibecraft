import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { isPathInside } from '../lib/paths.mjs';

const AGY_TIMEOUT_MS = 610000;
const STDERR_TAIL_LIMIT = 4096;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function resolveAgyBinary() {
  if (process.platform !== 'win32') return 'agy';
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const candidate of ['agy.exe', 'agy.cmd', 'agy.bat']) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return 'agy';
}

function parseResultLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && parsed.result ? parsed.result : null;
  } catch {
    return null;
  }
}

function extractStreamResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const result = parseResultLine(lines[i]);
    if (result) return result;
  }
  return null;
}

function terminateChild(child) {
  try { child.kill('SIGTERM'); } catch {}
  const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
  killer.unref?.();
}

function drainStreamLines(buffer, onResult) {
  let rest = buffer;
  let newline = rest.indexOf('\n');
  while (newline !== -1) {
    const result = parseResultLine(rest.slice(0, newline));
    if (result) onResult(result);
    rest = rest.slice(newline + 1);
    newline = rest.indexOf('\n');
  }
  if (rest.length > MAX_BUFFER_BYTES && !rest.trimStart().startsWith('{')) {
    return rest.slice(-64 * 1024);
  }
  return rest;
}

function runAgyStreaming(args, cwd, timeoutMs = AGY_TIMEOUT_MS, signal) {
  return new Promise((resolvePromise, reject) => {
    const bin = resolveAgyBinary();
    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin),
    });
    let buffer = '';
    let latestResult = null;
    let stderrTail = '';
    let timedOut = false;
    let aborted = false;

    const onAbort = () => { aborted = true; terminateChild(child); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; terminateChild(child); }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer = drainStreamLines(buffer + chunk, (res) => { latestResult = res; });
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => {
      cleanup();
      const tailResult = buffer.trim() ? parseResultLine(buffer) : null;
      if (tailResult) latestResult = tailResult;
      if (aborted) return reject(Object.assign(new Error('工作区审查已取消。'), { code: 'ABORT_ERR', stderr: stderrTail }));
      if (timedOut) return reject(Object.assign(new Error('审查超时（超过 10 分钟），请缩小审查范围后重试。'), { code: 'ETIMEDOUT', stderr: stderrTail }));
      if (code !== 0) return reject(Object.assign(new Error(`agy exited with code ${code}`), { code, stderr: stderrTail }));
      resolvePromise(latestResult);
    });
  });
}

function formatReviewResult(result) {
  if (!result) return 'AGY 没有发送结束事件，请重试。';
  if (result.status === 'SUCCESS' && result.response?.trim()) return result.response.trim();
  if (Array.isArray(result.denied_actions) && result.denied_actions.length) {
    const names = result.denied_actions.map(a => a?.display_name || a?.action).filter(Boolean).join('、');
    return `AGY 工具权限请求被拒绝：${names || '未知工具'}。`;
  }
  if (result.status !== 'SUCCESS' && result.error) return `AGY 审查失败：${result.error}`;
  if (result.status === 'SUCCESS') return 'AGY 最终聊天回复为空，请重试。';
  return 'AGY 未返回完整的审查结果，请重试。';
}

export async function reviewWorkspace(root, request, command, { signal } = {}) {
  if (!root || !isAbsolute(root)) throw new Error('尚未识别当前会话的项目目录。请先在项目中启动一次 AGY 对话。');
  let cwd;
  try {
    cwd = await realpath(root);
  } catch {
    throw new Error('无法访问当前会话的项目目录，请检查目录是否存在。');
  }
  const text = String(request.text || '').trim();
  let task;
  switch (request.mode) {
    case 'all':
      task = '审查整个项目的业务源代码，包括本次没有改动的文件。先列出审查范围，跳过依赖和生成物，按严重程度给出有证据的问题、影响和修复建议。说明实际覆盖范围与遗漏。';
      break;
    case 'file': {
      if (!text || isAbsolute(text)) throw new Error('请输入项目内文件的相对路径。');
      const path = await realpath(resolve(cwd, text)).catch(() => null);
      if (!path || !isPathInside(cwd, path) || !(await stat(path).catch(() => null))?.isFile()) {
        throw new Error('找不到该项目内的文件，请检查相对路径。');
      }
      const name = relative(cwd, path);
      task = '审查指定文件的完整内容，给出有证据的问题、影响和修复建议。文件路径为 ' + JSON.stringify(name);
      break;
    }
    case 'business':
      if (!text || text.length > 2000) throw new Error('请输入 1 到 2000 字的业务描述。');
      task = '根据以下业务描述，在项目中查找实现，解释从入口到结果的调用链、数据变化与异常分支。标出找不到依据的环节。业务描述为 ' + JSON.stringify(text);
      break;
    default:
      throw new Error('未知的审查类型。');
  }
  const prompt = '只读分析当前项目，不修改文件，不要生成实施计划，无需调用 MCP 或终端命令，直接在最终聊天回复中写出完整中文报告。用中文简洁回答，分为「### 结论」「### 关键问题」「### 修复建议」，用短列表呈现，引用实际文件:行号。' + task;
  const args = ['--mode', 'plan', '--output-format', 'stream-json', '--print-timeout', '600s', '--print', prompt];
  try {
    let result;
    if (typeof command === 'function') {
      const { stdout } = await command('agy', args, { cwd, timeout: AGY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      result = extractStreamResult(stdout);
    } else {
      result = await runAgyStreaming(args, cwd, AGY_TIMEOUT_MS, signal);
    }
    return formatReviewResult(result);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('无法启动 agy，请检查 CLI 安装和项目目录。');
    if (error.code === 'ETIMEDOUT' || error.code === 'ABORT_ERR') throw error;
    throw new Error('AGY 审查失败：' + (error.stderr?.trim().slice(-500) || '请检查 AGY 登录状态，或缩小范围后重试。'));
  }
}
