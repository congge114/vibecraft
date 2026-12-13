import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { computeWorkspaceFingerprint, describeWorkspaceReview, evaluateStaleStatus } from '../lib/workspace-review-task.mjs';

const exec = promisify(execFile);

function run(file, args, options) {
  const pending = exec(file, args, options);
  // Codex also reads piped stdin when a prompt argument is supplied.
  pending.child.stdin.end();
  return pending;
}
const timeout = 600_000;

async function codexBinary() {
  if (process.platform === 'win32') return 'codex.exe';
  const local = join(homedir(), '.local', 'bin', 'codex');
  return access(local).then(() => local, () => 'codex');
}

export async function runCodexWorkspaceAudit(root, request, command = run, { signal } = {}) {
  const { cwd, task } = await describeWorkspaceReview(root, request);
  const prompt = [
    '对当前项目做只读分析。只查看当前项目的源码，不修改文件，不运行项目脚本，不调用外部工具或联网。',
    task,
    '直接在最终回复中写完整中文报告。引用真实文件和行号，说明覆盖范围，以及哪些结论缺少依据。',
  ].join('\n');
  const scratch = await mkdtemp(join(tmpdir(), 'vibecraft-codex-'));
  const reportPath = join(scratch, 'report.md');
  try {
    await command(await codexBinary(), [
      '--ask-for-approval', 'never',
      'exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
      '--disable', 'plugins', '--disable', 'hooks',
      '--output-last-message', reportPath, '--', prompt,
    ], { cwd, timeout, signal, maxBuffer: 4 * 1024 * 1024 });
    const report = (await readFile(reportPath, 'utf8').catch(() => '')).trim();
    if (!report) throw new Error('Codex 已结束审查，但最终回复为空。');
    return report;
  } catch (error) {
    if (signal?.aborted || error.code === 'ABORT_ERR' || error.name === 'AbortError') {
      throw Object.assign(new Error('Codex 审查已取消。'), { code: 'ABORT_ERR' });
    }
    if (error.code === 'ENOENT') throw new Error('无法启动 Codex CLI，请检查本机安装。');
    if (error.killed) throw new Error('Codex 审查未在 10 分钟内完成。');
    if (error.stderr) {
      const detail = error.stderr.split('\n').filter(line => /^ERROR:/.test(line)).at(-1);
      throw new Error(detail ? 'Codex 审查失败。' + detail.slice(6, 306) : 'Codex 审查失败，请检查 Codex 的登录状态和模型配置。');
    }
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function cancelCodexAudit(state) {
  if (!state.auditController || !state.workspace?.busy) return false;
  const controller = state.auditController;
  state.auditSeq++;
  state.auditController = null;
  Object.assign(state.workspace, { status: 'cancelled', busy: false, message: '审查已取消。', finishedAt: Date.now() });
  controller.abort();
  return true;
}

export async function refreshAuditStaleness(workspace) {
  if (!workspace?.startFingerprint || !workspace.root) return 'unknown';
  const current = await computeWorkspaceFingerprint(workspace.root, workspace);
  workspace.staleStatus = evaluateStaleStatus(workspace.startFingerprint, current);
  return workspace.staleStatus;
}

export async function runCodexAuditIntoState(state, root, request, onDone, auditFn = runCodexWorkspaceAudit) {
  const id = state.auditSeq = (state.auditSeq || 0) + 1;
  state.auditController?.abort();
  const controller = state.auditController = new AbortController();
  const workspace = { id, root, status: 'running', busy: true, mode: request.mode, text: request.text || '',
    startedAt: Date.now(), report: '', error: '', message: '', staleStatus: 'unknown' };
  state.workspace = workspace;
  const active = () => state.auditSeq === id && state.workspace === workspace;
  try {
    const startFingerprint = await computeWorkspaceFingerprint(root, request);
    if (!active()) return;
    workspace.startFingerprint = startFingerprint;
    const report = await auditFn(root, request, run, { signal: controller.signal });
    if (!active()) return;
    const current = await computeWorkspaceFingerprint(root, request);
    if (!active()) return;
    const entry = { id, mode: workspace.mode, text: workspace.text, report, startedAt: workspace.startedAt,
      finishedAt: Date.now(), startFingerprint, staleStatus: evaluateStaleStatus(startFingerprint, current), root };
    Object.assign(workspace, entry, { status: 'done', message: report });
    state.auditHistory = [entry, ...(state.auditHistory || [])].slice(0, 3);
  } catch (error) {
    if (!active()) return;
    const cancelled = error.code === 'ABORT_ERR' || error.name === 'AbortError' || controller.signal.aborted;
    workspace.status = cancelled ? 'cancelled' : 'error';
    workspace.error = cancelled ? '' : error.message;
    workspace.message = cancelled ? '审查已取消。' : error.message;
    workspace.finishedAt = Date.now();
  } finally {
    if (active()) {
      state.auditController = null;
      workspace.busy = false;
      onDone?.(workspace);
    }
  }
}
