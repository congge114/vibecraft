import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describeWorkspaceReview } from '../lib/workspace-review-task.mjs';

const AGY_TIMEOUT_MS = 610000;
const STDERR_TAIL_LIMIT = 4096;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export function resolveAgyBinary() {
  if (process.platform !== 'win32') return 'agy';
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const candidate of ['agy.exe', 'agy.cmd', 'agy.bat']) {
    for (const dir of dirs) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return 'agy';
}

function parseEvent(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function eventStage(event) {
  if (!event || typeof event !== 'object' || event.result) return '';
  const tool = event.tool_call ?? event.tool_use ?? event.tool ?? event.action
    ?? (event.content_block?.type === 'tool_use' ? event.content_block : null);
  const name = typeof tool === 'string' ? tool : tool?.display_name || tool?.name || event.display_name
    || event.tool_name || (/tool|action/i.test(event.type) ? event.name : '');
  const step = event.step ?? event.phase ?? event.status;
  const label = name || (typeof step === 'string' ? step : step?.display_name || step?.name || step?.status);
  if (typeof label !== 'string' || !label.trim()) return '';
  if (/read|view[_ -]?file|cat_file|读取|查看文件/i.test(label)) return '正在读取源码';
  if (/search|grep|find|analy[sz]|thinking|reasoning|搜索|检索|分析/i.test(label)) return '正在分析代码';
  if (/report|summari[sz]|finaliz|compos|writing_response|整理报告|总结/i.test(label)) return '正在整理报告';
  return name ? '正在执行 ' + name.trim() : '';
}

export function parseStreamStage(line) {
  return eventStage(parseEvent(line));
}

function streamReader(onStage) {
  let previous = '';
  let result = null;
  function accept(line) {
    const event = parseEvent(line);
    if (event?.result) result = event.result;
    const stage = eventStage(event);
    if (stage && stage !== previous) {
      previous = stage;
      onStage?.(stage);
    }
  }
  return { accept, result: () => result };
}

function terminateChild(child) {
  try { child.kill('SIGTERM'); } catch {}
  const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
  killer.unref?.();
}

function drainStreamLines(buffer, accept) {
  let rest = buffer;
  let newline = rest.indexOf('\n');
  while (newline !== -1) {
    accept(rest.slice(0, newline));
    rest = rest.slice(newline + 1);
    newline = rest.indexOf('\n');
  }
  if (rest.length > MAX_BUFFER_BYTES && !rest.trimStart().startsWith('{')) {
    return rest.slice(-64 * 1024);
  }
  return rest;
}

function runAgyStreaming(args, cwd, timeoutMs = AGY_TIMEOUT_MS, { signal, onStage } = {}) {
  return new Promise((resolvePromise, reject) => {
    const bin = resolveAgyBinary();
    const batch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
    // Batch wrappers receive only fixed flags. Keep the complete prompt off the command line.
    const child = spawn(batch ? process.env.ComSpec || 'cmd.exe' : bin,
      batch ? ['/d', '/v:off', '/s', '/c', '""%VIBECRAFT_AGY_BIN%" ' + args.slice(0, -1).join(' ') + '"'] : args, {
      cwd,
      stdio: [batch ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      ...(batch && { windowsVerbatimArguments: true, env: { ...process.env, VIBECRAFT_AGY_BIN: bin } }),
    });
    if (batch) {
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
      child.stdin.end(args.at(-1) + '\n');
    }
    let buffer = '';
    const reader = streamReader(onStage);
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
      buffer = drainStreamLines(buffer + chunk, reader.accept);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code) => {
      cleanup();
      if (buffer.trim() && !aborted) reader.accept(buffer);
      if (aborted) return reject(Object.assign(new Error('工作区审查已取消。'), { code: 'ABORT_ERR', stderr: stderrTail }));
      if (timedOut) return reject(Object.assign(new Error('审查超时（超过 10 分钟），请缩小审查范围后重试。'), { code: 'ETIMEDOUT', stderr: stderrTail }));
      if (code !== 0) return reject(Object.assign(new Error(`agy exited with code ${code}`), { code, stderr: stderrTail }));
      resolvePromise(reader.result());
    });
  });
}

function formatReviewResult(result) {
  if (!result) throw new Error('AGY 没有发送结束事件，请重试。');
  if (Array.isArray(result.denied_actions) && result.denied_actions.length) {
    const names = result.denied_actions.map(a => a?.display_name || a?.action).filter(Boolean).join('、');
    throw new Error(`AGY 工具权限请求被拒绝：${names || '未知工具'}。`);
  }
  if (result.status !== 'SUCCESS') throw new Error(result.error ? 'AGY 审查失败：' + result.error : 'AGY 未返回完整的审查结果，请重试。');
  if (typeof result.response !== 'string' || !result.response.trim()) throw new Error('AGY 最终聊天回复为空，请重试。');
  return result.response.trim();
}

export async function reviewWorkspace(root, request, command, { signal, onStage } = {}) {
  const { cwd, task } = await describeWorkspaceReview(root, request);
  const prompt = '只读分析当前项目，不修改文件，不要生成实施计划，无需调用 MCP 或终端命令，直接在最终聊天回复中写出完整中文报告。用中文简洁回答，分为「### 结论」「### 关键问题」「### 修复建议」，用短列表呈现，引用实际文件:行号。' + task;
  const args = ['--mode', 'plan', '--output-format', 'stream-json', '--print-timeout', '600s', '--print', prompt];
  let result;
  try {
    if (typeof command === 'function') {
      const { stdout } = await command('agy', args, { cwd, signal, timeout: AGY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      const reader = streamReader(onStage);
      for (const line of String(stdout || '').split(/\r?\n/)) reader.accept(line);
      result = reader.result();
    } else {
      result = await runAgyStreaming(args, cwd, AGY_TIMEOUT_MS, { signal, onStage });
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('无法启动 agy，请检查 CLI 安装和项目目录。');
    if (error.code === 'ETIMEDOUT' || error.code === 'ABORT_ERR') throw error;
    throw new Error('AGY 审查失败：' + (error.stderr?.trim().slice(-500) || '请检查 AGY 登录状态，或缩小范围后重试。'));
  }
  return formatReviewResult(result);
}
