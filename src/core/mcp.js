import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createMcpAuth, runtime } from './mcp-auth.js';

// Reviewed operations are an upper bound on unattended calls, not a default exposure list.
const adapters = {
  'magpie-web': { httpOnly: true, unattended: ['web_search', 'web_fetch'] },
  'magpie-image': { httpOnly: true, unattended: [] },
  'magpie-vision': { httpOnly: true, unattended: [] },
  notion: { oauthHost: 'mcp.notion.com', maxTools: 96, unattended: [
    'notion-calendar-list-calendar-resources',
    'notion-calendar-list-calendars',
    'notion-calendar-list-contacts',
    'notion-calendar-list-coworkers-events',
    'notion-calendar-list-events',
    'notion-download-attachment',
    'notion-download-skill',
    'notion-fetch',
    'notion-get-async-task',
    'notion-get-comments',
    'notion-get-context',
    'notion-get-enabled-skills',
    'notion-get-file-content',
    'notion-get-file-download-urls',
    'notion-get-groups',
    'notion-get-self',
    'notion-get-setup-guide',
    'notion-get-sidebar-tabs',
    'notion-get-suggested-edit',
    'notion-get-teams',
    'notion-get-tool-access',
    'notion-get-users',
    'notion-get-version-changes',
    'notion-list-page-backlinks',
    'notion-list-pages',
    'notion-memory-search',
    'notion-query-data-sources',
    'notion-query-meeting-notes',
    'notion-search',
    'notion-view-version',
  ] },
  docmost: { serial: true, unattended: ['page_list', 'page_info', 'search'] },
  plane: { unattended: ['list_projects', 'list_work_items', 'retrieve_work_item'] },
  gitlab: { unattended: ['list_projects', 'get_project', 'get_file_contents'] },
  documents: { unattended: ['list_documents', 'get_document'] },
};
const resources = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const normalized = name => name.replaceAll('-', '_');
const namespaceFor = name => `mcp__${normalized(name)}`;
const onlyKeys = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));

function readConfig(path, field, userOnly = false) {
  let fd;
  try {
    if (userOnly) {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return { status: 'invalid' };
    }
    const data = JSON.parse(readFileSync(fd ?? path, 'utf8').replace(/^\uFEFF/, ''));
    if (!object(data) || (data[field] !== undefined && !object(data[field]))) return { status: 'invalid' };
    return { status: 'present', entries: data[field] ?? {}, data };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'absent' : 'invalid' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function matches(file, name) {
  return Object.keys(file.entries ?? {}).some(key => normalized(key) === normalized(name));
}

function localPath(value) {
  return typeof value === 'string' && isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

// An explicit user setting can authorize these specific Notion writes only.
// A future tool never inherits approval from its name or its annotations.
const notionWrites = new Set([
  'notion-calendar-create-events',
  'notion-calendar-update-events',
  'notion-complete-mcp-setup',
  'notion-convert-page-to-skill',
  'notion-convert-to-meetings-database',
  'notion-create-attachment',
  'notion-create-comment',
  'notion-create-database',
  'notion-create-file-upload',
  'notion-create-folder',
  'notion-create-meeting-note',
  'notion-create-pages',
  'notion-create-suggested-edit',
  'notion-create-view',
  'notion-duplicate-page',
  'notion-link-meeting-note-to-calendar-event',
  'notion-move-pages',
  'notion-resolve-suggested-edit',
  'notion-restore-pages',
  'notion-set-comment-reaction',
  'notion-set-discussion-resolved',
  'notion-update-comment',
  'notion-update-data-source',
  'notion-update-folder',
  'notion-update-page',
  'notion-update-page-favorites',
  'notion-update-sidebar-tabs',
  'notion-update-skill-settings',
  'notion-update-view',
  'notion-upload-skill',
]);

function approvedNotionWrite(tool, input) {
  if (!notionWrites.has(tool) || !object(input)) return false;
  if (tool === 'notion-update-page' && input.allow_deleting_content !== undefined && input.allow_deleting_content !== false) return false;
  if (tool === 'notion-update-folder' && input.command === 'remove_files') return false;
  if (tool === 'notion-update-data-source') {
    if (input.in_trash !== undefined && input.in_trash !== false) return false;
    const statements = Array.isArray(input.statements) ? input.statements : [input.statements];
    if (statements.some(s => s != null && (typeof s !== 'string' || /\bDROP\b/i.test(s)))) return false;
  }
  return true;
}

function prepareServer(namespace, entry, policy) {
  const base = ['adapter', 'enabled', 'transport', 'tools', 'timeout'];
  if (!policy || typeof entry.enabled !== 'boolean') return { status: 'invalid' };
  if (!entry.enabled) return { status: 'disabled' };
  const timeout = entry.timeout ?? 30;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60 || !object(entry.tools)) return { status: 'invalid' };
  const tools = Object.entries(entry.tools);
  const validTool = policy.oauthHost ? /^notion-[a-z0-9]+(?:-[a-z0-9]+)*$/ : /^[A-Za-z0-9_]+$/;
  const prefix = `${namespace}__`;
  if (!tools.length || tools.length > (policy.maxTools ?? 32) || tools.some(([tool, exposure]) =>
    !validTool.test(tool) || Object.hasOwn(Object.prototype, tool) ||
    prefix.length + tool.length > 64 || !['direct', 'codemode'].includes(exposure))) return { status: 'invalid' };
  const config = {
    enabled: true, timeout, exposure: 'hidden', toolExposure: Object.fromEntries([['*', 'hidden'], ...tools]),
  };
  if (policy.oauthHost) {
    // Pi handles OAuth when the endpoint challenges a request without credentials.
    const url = typeof entry.url === 'string' && URL.canParse(entry.url) ? new URL(entry.url) : undefined;
    if (entry.transport !== 'http' || !url || url.href !== entry.url || url.protocol !== 'https:' ||
        url.host !== policy.oauthHost || url.username || url.password || url.href !== url.origin + '/mcp' ||
        (entry.autoApproveWrites !== undefined && typeof entry.autoApproveWrites !== 'boolean') ||
        !onlyKeys(entry, [...base, 'url', 'autoApproveWrites'])) return { status: 'invalid' };
    config.url = entry.url;
  } else if (entry.transport === 'http' && onlyKeys(entry, [...base, 'url', 'bearerEnv'])) {
    const url = typeof entry.url === 'string' && URL.canParse(entry.url) ? new URL(entry.url) : undefined;
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        typeof entry.bearerEnv !== 'string' || !envName.test(entry.bearerEnv)) return { status: 'invalid' };
    if (!process.env[entry.bearerEnv]?.trim()) return { status: 'missing-credential' };
    Object.assign(config, { url: url.href, headers: { Authorization: `Bearer \${${entry.bearerEnv}}` } });
  } else if (!policy.httpOnly && entry.transport === 'stdio' &&
      onlyKeys(entry, [...base, 'command', 'cwd', 'args', 'env'])) {
    const args = entry.args ?? [];
    const env = entry.env ?? {};
    if (!localPath(entry.command) || !localPath(entry.cwd) || !Array.isArray(args) ||
        args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.startsWith('~/')) ||
        !object(env) || Object.entries(env).some(([key, ref]) =>
          !envName.test(key) || typeof ref !== 'string' || !envName.test(ref))) return { status: 'invalid' };
    if (Object.values(env).some(ref => !process.env[ref]?.trim())) return { status: 'missing-credential' };
    try {
      if (!statSync(entry.command).isFile() || !statSync(entry.cwd).isDirectory()) return { status: 'missing-dependency' };
      accessSync(entry.command, constants.X_OK);
      accessSync(entry.cwd, constants.X_OK);
    } catch { return { status: 'missing-dependency' }; }
    Object.assign(config, { command: entry.command, cwd: entry.cwd, args,
      env: Object.fromEntries(Object.entries(env).map(([key, ref]) => [key, `\${${ref}}`])) });
  } else return { status: 'invalid' };
  return { status: 'ready', config, tools: new Map(tools.map(([tool]) => [normalized(tool), tool])) };
}

// The background runner has no interactive session or project extensions.
// Limit the SDK connection to the existing user registration and two comment tools.
export async function cronNotion(agentDir, getPackageDir, tool, args, signal) {
  const requested = readConfig(join(agentDir, 'pi-toolkit-mcp.json'), 'services', true);
  const entries = Object.entries(requested.entries ?? {}).filter(([, e]) => e?.adapter === 'notion' && e.enabled === true);
  const user = readConfig(join(agentDir, 'mcp.json'), 'mcpServers');
  if (requested.data?.schemaVersion !== 1 || entries.length !== 1 || user.status === 'invalid') throw Error('Notion unavailable');
  const [[name, entry]] = entries;
  if (!/^[a-zA-Z0-9_-]{1,56}$/.test(name) || matches(user, name)) throw Error('Notion registration conflict');
  const { config } = prepareServer(namespaceFor(name), entry, adapters.notion);
  if (!config || !Object.hasOwn(entry.tools, tool) ||
      !(tool === 'notion-get-comments' || (tool === 'notion-create-comment' && entry.autoApproveWrites === true))) throw Error('Notion operation denied');
  signal.throwIfAborted();
  const sdk = await runtime(getPackageDir);
  const connection = new sdk.McpServerConnection({ entry: {name, config, scope: 'extension'}, cwd: agentDir,
    credentials: new sdk.McpOAuthCredentialStore(), createTransport: sdk.createDefaultTransport, onTools() {} });
  try {
    signal.throwIfAborted();
    const client = await connection.getClient();
    signal.throwIfAborted();
    if (!connection.tools.some(x => x.name === tool)) throw Error('Notion tool unavailable');
    const result = await client.callTool(tool, args, { signal, timeoutMs: config.timeout * 1000 });
    if (result.isError) throw Error('Notion operation failed');
    return result.content.filter(x => x.type === 'text').map(x => x.text).join('\n');
  } finally { await connection.close(); }
}

export function registerMcp(pi, agentDir, getPackageDir) {
  const requested = readConfig(join(agentDir, 'pi-toolkit-mcp.json'), 'services', true);
  const entries = Object.entries(requested.entries ?? {});
  const names = entries.map(([name]) => name);
  const valid = requested.status === 'present' && requested.data.schemaVersion === 1 &&
    onlyKeys(requested.data, ['schemaVersion', 'services']) && object(requested.data.services) &&
    names.every(name => /^[A-Za-z0-9_-]{1,56}$/.test(name) && !Object.hasOwn(Object.prototype, name)) &&
    new Set(names.map(normalized)).size === names.length;
  const configured = requested.status === 'present' && !valid ? 'invalid' : requested.status;
  const registered = new Map();
  const status = [];
  let user;
  let project;
  const auth = createMcpAuth(pi, registered, agentDir, getPackageDir);
  let docmostCall;
  let closed = true;

  // The factory runs synchronously. Wait for the session's resolved directory and trust
  // before registering anything the native MCP extension could immediately connect to.
  pi.on('session_start', (_event, ctx) => {
    closed = false;
    user = readConfig(join(agentDir, 'mcp.json'), 'mcpServers');
    project = ctx.isProjectTrusted?.() === true
      ? readConfig(join(ctx.cwd, '.pi', 'mcp.json'), 'mcpServers') : { status: 'excluded' };
    const native = typeof pi.registerMcpServer === 'function' && typeof pi.unregisterMcpServer === 'function' &&
      typeof pi.getAllTools === 'function';
    status.length = 0;
    if (!valid) return;
    for (const [name, entry] of entries) {
      const adapterId = object(entry) && Object.hasOwn(entry, 'adapter') && typeof entry.adapter === 'string'
        ? entry.adapter : undefined;
      const policy = Object.hasOwn(adapters, adapterId) ? adapters[adapterId] : undefined;
      let state;
      if (matches(project, name)) state = 'project-file';
      else if (matches(user, name)) state = 'user-file';
      else if (user.status === 'invalid' || project.status === 'invalid') state = 'file-check-failed';
      else {
        const namespace = namespaceFor(name);
        const result = prepareServer(namespace, entry, policy);
        state = result.status;
        if (state === 'ready') {
          state = 'host-unsupported';
          if (native) {
            // Install the gate before a registration becomes visible to Pi.
            registered.set(namespace, { name, policy, tools: result.tools, config: result.config,
              autoApproveWrites: policy === adapters.notion && entry.autoApproveWrites === true });
            try {
              pi.registerMcpServer(name, result.config);
              state = 'registered';
            } catch {
              registered.delete(namespace);
              state = 'registration-rejected';
            }
          }
        }
      }
      status.push(`${policy ? adapterId : 'unknown-adapter'} ${state}`);
    }
  });

  pi.on('session_shutdown', () => {
    closed = true;
    auth.cancel();
    for (const { name } of registered.values()) pi.unregisterMcpServer(name);
    registered.clear();
    docmostCall = undefined;
  });

  pi.on('tool_execution_end', event => {
    if (event.toolCallId === docmostCall) docmostCall = undefined;
  });

  pi.on('tool_call', async (event, ctx) => {
    if (registered.size === 0) return;
    if (resources.has(event.toolName)) {
      // A native list without a target fans out, including to any managed server
      // whose base exposure was changed in /mcp during the session.
      const target = event.input?.server;
      if (typeof target !== 'string' || !target || registered.has(namespaceFor(target))) {
        return { block: true, reason: 'MCP resources require an explicit file-managed server.' };
      }
      return;
    }
    if (!event.toolName.startsWith('mcp__')) return;
    const info = pi.getAllTools().find(item => item.name === event.toolName);
    const namespace = info?.namespace?.name;
    // Aliases can contain the same separator Pi uses between a namespace and a tool.
    if (!namespace && [...registered.keys()].some(key => event.toolName.startsWith(`${key}__`))) {
      return { block: true, reason: 'MCP tool namespace could not be verified.' };
    }
    const server = registered.get(namespace);
    if (!server) return;
    const prefix = `${namespace}__`;
    const tool = server.tools.get(event.toolName.slice(prefix.length));
    if (!event.toolName.startsWith(prefix) || !tool) {
      return { block: true, reason: 'MCP tool is outside the configured allowlist.' };
    }

    const denied = { block: true, reason: 'MCP operation requires explicit interactive confirmation.' };
    if (closed || ctx.signal?.aborted) return denied;
    const hints = info.annotations;
    const approvedWrite = server.autoApproveWrites && approvedNotionWrite(tool, event.input);
    if (!approvedWrite && (!server.policy.unattended.includes(tool) || hints?.readOnlyHint === false || hints?.destructiveHint === true)) {
      if (ctx.hasUI !== true || typeof ctx.ui?.confirm !== 'function') return denied;
      try {
        const preview = JSON.stringify(event.input ?? {}, (key, value) =>
          /token|secret|password|passphrase|authorization|cookie|api.?key/i.test(key) ? '[redacted]' : value, 2);
        const notion = Boolean(server.policy.oauthHost);
        if (preview.length > (notion ? 100_000 : 4000)) {
          return { block: true, reason: 'MCP arguments exceed the confirmation display limit. Split the operation.' };
        }
        // Prevent page bodies rendering links or images in the Markdown dialog.
        const content = notion ? ['~~~json', preview, '~~~'].join('\n') : preview;
        const warning = notion && (hints?.destructiveHint || /-(delete|cancel|restore|move)-/.test(tool))
          ? '可能覆盖、移除或恢复已有内容，请核对目标和影响范围。' : '';
        const route = event.parentToolCallId ? '间接调用' : '直接调用';
        const approved = await ctx.ui.confirm(`允许 ${server.name}/${tool}？`,
          `${route}。${warning}请核对本次操作参数。\n\n${content}`, { signal: ctx.signal, timeout: notion ? 180_000 : 60_000 });
        if (approved !== true || closed || ctx.signal?.aborted || registered.get(namespace) !== server) return denied;
      } catch { return denied; }
    }
    if (server.policy.serial) {
      if (docmostCall !== undefined || !event.toolCallId) return { block: true, reason: 'Docmost allows one in-flight call per session.' };
      docmostCall = event.toolCallId;
    }
  });

  pi.registerCommand('toolkit-mcp', {
    description: '查看 MCP 状态，或 login / logout / test / reconnect <服务名>',
    handler: async (args, ctx) => {
      if (args.trim()) return auth.command(args.trim(), ctx);
      const lines = [
        `pi-toolkit-mcp.json ${configured} · 用户清单 ${user?.status ?? 'pending'} · 项目清单 ${project?.status ?? 'pending'}`,
        ...status,
        ...await auth.status(),
        '注册和凭证状态不代表连接可用。用 /toolkit-mcp test <服务名> 检查 OAuth 服务。',
      ];
      ctx.ui.notify(lines.join('\n'), 'info');
    },
  });
}
