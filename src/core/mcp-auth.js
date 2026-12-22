// Keep OAuth in Pi. Its MCP runtime isn't a public export, so resolve it only
// from the running SDK, lazily, and never fall back to a project dependency.
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const key = Symbol.for('pi-agent-router.mcp-auth.busy.v1');
const busy = globalThis[key] ??= new Set();

export async function runtime(getPackageDir) {
  const dir = getPackageDir?.();
  if (process.env.PI_PACKAGE_DIR || !dir || !isAbsolute(dir) ||
      JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== '@earendil-works/pi-coding-agent') {
    throw Error('unsupported SDK');
  }
  const path = join(dir, 'dist/extensions/mcp/runtime.js');
  const sdk = await import(pathToFileURL(path).href);
  if (['McpServerConnection', 'createDefaultTransport', 'McpOAuthCredentialStore', 'signInMcpServer']
    .some(field => typeof sdk[field] !== 'function')) throw Error('unsupported MCP API');
  return sdk;
}

function loginPrompt(ctx, server) {
  let page;
  return {
    showAuthorizationUrl(url) {
      if (url.origin !== new URL(server.config.url).origin || url.pathname !== '/authorize' ||
          url.username || url.password || !url.searchParams.get('state')) throw Error('unexpected authorization page');
      page = url;
    },
    async promptForRedirectUrl(signal) {
      const link = page.href.replaceAll('(', '%28').replaceAll(')', '%29');
      const redirect = new URL(page.searchParams.get('redirect_uri'));
      // Pi Web also reports tui. Its input title renders Markdown.
      const title = `[打开 Notion 授权页](<${link}>)`;
      let tip = '核对工作区和权限后同意。本机会自动返回。异机若无法连接，请将地址栏完整回调链接粘贴到下方，切勿发到聊天中。';
      while (!signal.aborted) {
        const value = (await ctx.ui.input(`${title}\n\n${tip}`, '完整回调地址', { signal }))?.trim();
        if (!value || signal.aborted) return undefined;
        if (URL.canParse(value)) {
          const cb = new URL(value);
          if (cb.origin === redirect.origin && cb.pathname === redirect.pathname && !cb.username && !cb.password &&
              cb.searchParams.get('state') === page.searchParams.get('state') &&
              (cb.searchParams.has('code') || cb.searchParams.has('error'))) return value;
        }
        tip = '地址不属于本次授权，请粘贴本次浏览器跳转后的完整地址，或取消。';
      }
    },
  };
}

export function createMcpAuth(pi, registered, agentDir, getPackageDir) {
  const pending = new Set();
  const services = () => [...registered.values()].filter(item => item.policy.oauthHost);
  async function status() {
    const items = services();
    if (!items.length) return [];
    try {
      const sdk = await runtime(getPackageDir);
      const store = new sdk.McpOAuthCredentialStore();
      return items.map(({ name, config }) => store.tokens(name, config.url)
        ? `${name} · 已保存授权` : `${name} · 未授权 · /toolkit-mcp login ${name}`);
    } catch { return ['无法检查 Pi OAuth 状态']; }
  }
  async function command(args, ctx) {
    const [action, name, extra] = args.split(/\s+/);
    const item = services().find(service => service.name === name);
    const notify = (s, level = 'info') => ctx.ui.notify(s, level);
    if (!item || extra || !['login', 'logout', 'test', 'reconnect'].includes(action)) {
      return notify('用法 /toolkit-mcp login|logout|test|reconnect <已注册的 OAuth 服务名>', 'warning');
    }
    if (!ctx.hasUI) return notify('请在交互会话中操作。', 'warning');
    const { config } = item;
    const id = JSON.stringify([agentDir, name.replaceAll('-', '_'), config.url]);
    if (busy.has(id)) return notify('此服务已有操作进行中，请先完成或取消。', 'warning');
    busy.add(id);
    const cancel = new AbortController();
    pending.add(cancel);
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(300_000), ...(ctx.signal ? [ctx.signal] : [])]);
    let connection;
    let closing;
    const stop = () => {
      if (connection) closing ??= Promise.resolve().then(() => connection.close()).catch(() => {});
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const sdk = await runtime(getPackageDir);
      signal.throwIfAborted();
      const credentials = new sdk.McpOAuthCredentialStore();
      const refresh = async () => {
        // An unchanged registration is coalesced by Pi. Drop the old connection
        // first so the host discards its cached tools, including after logout.
        if (!services().includes(item)) return;
        pi.unregisterMcpServer(name);
        await new Promise(resolve => setImmediate(resolve));
        if (services().includes(item)) pi.registerMcpServer(name, config);
      };
      if (action === 'logout') {
        if (await ctx.ui.confirm(`退出 ${name}？`, '会清除本机 Pi 保存的该服务授权，影响共享这一授权的会话。', { signal }) !== true) return;
        signal.throwIfAborted();
        // The SDK holds this cross-process lock through its final refresh write.
        await credentials.forServer(name, config.url).withRefreshLock(async () => {
          signal.throwIfAborted();
          credentials.remove(name, config.url);
          if (credentials.tokens(name, config.url)) throw Error('credentials still present');
        });
        await refresh();
        return notify(`${name} 已退出本机授权。`);
      }
      connection = new sdk.McpServerConnection({ entry: { name, config, scope: 'extension' }, cwd: agentDir,
        credentials, createTransport: sdk.createDefaultTransport, onTools() {} });
      try { await connection.getClient(); }
      catch (error) {
        if (connection.state !== 'needs-auth') throw error;
        if (action !== 'login') return notify(`${name} 需要授权，请执行 /toolkit-mcp login ${name}`, 'warning');
        await sdk.signInMcpServer({ serverUrl: config.url, store: credentials.forServer(name, config.url),
          settings: connection.oauthSettings(), challenge: connection.challenge, prompt: loginPrompt(ctx, item), signal });
        await connection.reconnect();
      }
      signal.throwIfAborted();
      const offered = new Set(connection.tools.map(tool => tool.name));
      const found = [...item.tools.values()].filter(tool => offered.has(tool)).length;
      if (action !== 'test') await refresh();
      notify(`${name} 已连接，发现白名单工具 ${found}/${item.tools.size}。`, found === item.tools.size ? 'info' : 'warning');
    } catch (error) {
      if (cancel.signal.aborted) return;
      if (signal.aborted || error?.name === 'McpSignInCancelledError') return notify('操作已取消或超时。');
      // Never echo OAuth responses, redirects, SDK exceptions or tool arguments.
      notify(`${name} 操作未完成，请用 /toolkit-mcp 检查状态，必要时使用 /mcp ${action === 'test' ? 'reconnect' : action} ${name}。`, 'error');
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      if (closing) {
        let timer;
        try {
          await Promise.race([closing, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
        } finally { clearTimeout(timer); }
      }
      pending.delete(cancel);
      busy.delete(id);
    }
  }
  return { command, status, cancel() { for (const controller of pending) controller.abort(); } };
}
