import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const AGY_TIMEOUT_MS = 610000;
const STDERR_TAIL_LIMIT = 4096;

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

function runAgyStreaming(args, cwd, timeoutMs = AGY_TIMEOUT_MS) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('agy', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buffer = '';
    let latestResult = null;
    let stderrTail = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const result = parseResultLine(buffer.slice(0, newline));
        if (result) latestResult = result;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      // Guard against a single malformed megabyte line without newlines.
      if (buffer.length > 512 * 1024) buffer = buffer.slice(-64 * 1024);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      if (buffer.trim()) {
        const result = parseResultLine(buffer);
        if (result) latestResult = result;
      }
      if (timedOut) {
        reject(Object.assign(new Error('审查超时（超过 10 分钟），请缩小审查范围后重试。'), { code: 'ETIMEDOUT', stderr: stderrTail }));
        return;
      }
      if (code !== 0) {
        reject(Object.assign(new Error(`agy exited with code ${code}`), { code, stderr: stderrTail }));
        return;
      }
      resolvePromise(latestResult);
    });
  });
}

export async function reviewWorkspace(root, request, command) {
  if (!root || !isAbsolute(root)) throw new Error('尚未识别当前会话的项目目录。请先在项目中启动一次 AGY 对话。');
  const cwd = await realpath(root);
  const text = String(request.text || '').trim();
  let task;
  switch (request.mode) {
    case 'all':
      task = '审查整个项目的业务源代码，包括本次没有改动的文件。先列出审查范围，跳过依赖和生成物，按严重程度给出有证据的问题、影响和修复建议。说明实际覆盖范围与遗漏。';
      break;
    case 'file': {
      if (!text || isAbsolute(text)) throw new Error('请输入项目内文件的相对路径。');
      const path = await realpath(resolve(cwd, text)).catch(() => null);
      const name = path && relative(cwd, path);
      if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name) || !(await stat(path)).isFile()) {
        throw new Error('找不到该项目内的文件，请检查相对路径。');
      }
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
  const prompt = '只读分析当前工作目录的项目，不修改文件。用中文回答，引用实际文件路径和行号。' + task;
  const args = ['--mode', 'plan', '--output-format', 'stream-json', '--print-timeout', '600s', '--print', prompt];
  try {
    let result;
    if (typeof command === 'function') {
      const { stdout } = await command('agy', args, { cwd, timeout: AGY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      result = extractStreamResult(stdout);
    } else {
      result = await runAgyStreaming(args, cwd, AGY_TIMEOUT_MS);
    }
    return result?.status === 'SUCCESS' && result.response?.trim()
      ? result.response.trim()
      : 'AGY 未返回完整的审查结果，请重试。';
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('无法启动 agy，请检查 CLI 安装和项目目录。');
    if (error.code === 'ETIMEDOUT') throw error;
    throw new Error('AGY 审查失败：' + (error.stderr?.trim().slice(-500) || '请检查 AGY 登录状态，或缩小范围后重试。'));
  }
}
