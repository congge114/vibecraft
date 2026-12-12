import { evaluateOverview } from './overview.mjs';

export function windowsTransport(env = process.env) {
  const port = Number(env.VIBECRAFT_CODEX_PORT);
  const pid = Number(env.VIBECRAFT_CODEX_PID);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('Windows 请通过 scripts/codex-windows.ps1 启动。');
  }
  const origin = '127.0.0.1:' + port;
  return {
    running() {
      try { process.kill(pid, 0); return true; } catch { return false; }
    },
    async pages() {
      const response = await fetch('http://' + origin + '/json/list', {
        redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error('Codex HTTP ' + response.status);
      return (await response.json()).map(page => ({ ...page, targetId: page.webSocketDebuggerUrl }));
    },
    connect(targetId) {
      const endpoint = new URL(targetId);
      if (endpoint.origin !== 'ws://' + origin || !endpoint.pathname.startsWith('/devtools/page/')) {
        throw new Error('Codex 窗口地址无效。');
      }
      return expression => evaluateOverview(endpoint, expression);
    },
  };
}
