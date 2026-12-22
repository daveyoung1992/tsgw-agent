import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerMcp } from '../src/core/mcp.js';

const credentialRef = 'TOOLKIT_MCP_TEST_KEY';
const http = (adapter, tools = { web_search: 'direct' }) => ({
  adapter, enabled: true, transport: 'http', url: 'https://mcp.example.invalid/private-marker', bearerEnv: credentialRef, tools,
});
const stdio = (adapter, tools = { list_projects: 'direct' }) => ({
  adapter, enabled: true, transport: 'stdio', command: process.execPath, cwd: tmpdir(), tools,
});

function fixture(t, { services, workspaceServices, user, project, trusted = true, api = true, toolInfo = true,
  credential = true, rejects, linked = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'toolkit-mcp-'));
  const cwd = join(dir, 'workspace');
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = process.env[credentialRef];
  if (credential) process.env[credentialRef] = 'synthetic-value';
  else delete process.env[credentialRef];
  t.after(() => {
    if (old === undefined) delete process.env[credentialRef];
    else process.env[credentialRef] = old;
  });
  const write = (path, value) => {
    if (value !== undefined) writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  if (services !== undefined) {
    const userConfig = join(dir, 'pi-toolkit-mcp.json');
    const source = linked ? join(cwd, 'pi-toolkit-mcp.json') : userConfig;
    write(source, { schemaVersion: 1, services });
    if (linked) symlinkSync(source, userConfig);
  }
  if (workspaceServices !== undefined) {
    write(join(cwd, '.pi', 'pi-toolkit-mcp.json'), { schemaVersion: 1, services: workspaceServices });
  }
  write(join(dir, 'mcp.json'), user);
  write(join(cwd, '.pi', 'mcp.json'), project);
  const events = new Map();
  const commands = new Map();
  const registrations = new Map();
  const tools = new Map();
  const addTool = (name, server, annotations) => {
    const namespace = server === undefined ? undefined : { name: `mcp__${server.replaceAll('-', '_')}` };
    tools.set(name, { name, namespace, annotations });
  };
  const pi = {
    on: (name, fn) => events.set(name, fn),
    registerCommand: (name, def) => commands.set(name, def),
  };
  if (toolInfo) pi.getAllTools = () => [...tools.values()];
  if (api) {
    pi.registerMcpServer = (name, config) => {
      if (name === rejects) throw Error('sensitive runtime details');
      registrations.set(name, config);
      for (const tool of Object.keys(config.toolExposure)) {
        if (tool !== '*') addTool(`mcp__${name.replaceAll('-', '_')}__${tool.replaceAll('-', '_')}`, name);
      }
    };
    pi.unregisterMcpServer = name => registrations.delete(name);
  }
  assert.equal(registerMcp(pi, dir), undefined);
  assert.ok(commands.has('toolkit-mcp'));
  assert.equal(registrations.size, 0);
  events.get('session_start')({}, { cwd, isProjectTrusted: () => trusted });
  return {
    dir, cwd, registrations, addTool,
    diagnose: async () => {
      let text;
      await commands.get('toolkit-mcp').handler('', { ui: { notify: value => { text = value; } } });
      return text;
    },
    call: (toolName, ctx = {}, fields = {}) => events.get('tool_call')({ toolName, toolCallId: 'call', ...fields }, ctx),
    end: toolCallId => events.get('tool_execution_end')({ toolCallId }),
    shutdown: () => events.get('session_shutdown')(),
  };
}

test('no toolkit config leaves native services and files alone', async t => {
  const user = { mcpServers: { plane: { command: '/private-marker', args: ['synthetic-value'] }, secret_alias: {} } };
  const project = { mcpServers: { plane: { enabled: false }, project_alias: {} } };
  const f = fixture(t, { user, project });
  assert.equal(f.registrations.size, 0);
  assert.equal(await f.call('mcp__plane__write_issue'), undefined);
  assert.equal(await f.call('list_mcp_resources'), undefined);
  const text = await f.diagnose();
  assert.match(text, /pi-toolkit-mcp\.json absent/);
  assert.match(text, /用户清单 present · 项目清单 present/);
  assert.doesNotMatch(text, /private-marker|secret_alias|project_alias|plane|synthetic-value/);
  assert.equal(readFileSync(join(f.dir, 'mcp.json'), 'utf8'), JSON.stringify(user));
  assert.equal(readFileSync(join(f.cwd, '.pi', 'mcp.json'), 'utf8'), JSON.stringify(project));
});

test('disabled user entries and trusted project overrides reserve normalized names', async t => {
  const f = fixture(t, {
    services: {
      'local-search': http('magpie-web'),
      'local-tasks': http('plane', { list_projects: 'direct' }),
      'local-pages': http('docmost', { page_list: 'direct' }),
      'other-pages': http('docmost', { page_list: 'direct' }),
    },
    user: { mcpServers: { local_search: { enabled: false }, 'local-pages': {} } },
    project: { mcpServers: { local_tasks: { enabled: false }, local_pages: null } },
  });
  assert.deepEqual([...f.registrations.keys()], ['other-pages']);
  const text = await f.diagnose();
  assert.match(text, /magpie-web user-file/);
  assert.match(text, /plane project-file/);
  assert.match(text, /docmost project-file/);
  f.addTool('mcp__local_pages__page_update', 'local_pages');
  assert.equal(await f.call('mcp__local_pages__page_update', {}, { parentToolCallId: 'script' }), undefined);
});

test('untrusted project entries cannot change registration or permissions', async t => {
  const f = fixture(t, {
    services: { 'local-search': http('magpie-web') },
    project: { mcpServers: { local_search: { enabled: false } } }, trusted: false,
  });
  assert.match(await f.diagnose(), /项目清单 excluded/);
  const config = f.registrations.get('local-search');
  assert.equal(config.exposure, 'hidden');
  assert.deepEqual(config.toolExposure, { '*': 'hidden', web_search: 'direct' });
  assert.equal(config.headers.Authorization, `Bearer \${${credentialRef}}`);
  assert.equal(await f.call('mcp__local_search__web_search'), undefined);
  f.shutdown();
  assert.equal(f.registrations.size, 0);
});

test('Notion uses Pi OAuth and gates normalized direct and nested names', async t => {
  const notion = { adapter: 'notion', enabled: true, transport: 'http', url: 'https://mcp.notion.com/mcp',
    tools: { 'notion-search': 'direct', 'notion-fetch': 'codemode', 'notion-update-page': 'direct' } };
  const f = fixture(t, { credential: false, services: {
    notes: notion, spoof: { ...notion, url: notion.url + '?redirect' },
    injected: { ...notion, bearerEnv: credentialRef }, local: stdio('notion', notion.tools),
    alias: { ...notion, tools: { notion_search: 'direct' } },
  } });
  assert.deepEqual([...f.registrations.keys()], ['notes']);
  assert.deepEqual(f.registrations.get('notes'), { enabled: true, timeout: 30, url: notion.url,
    exposure: 'hidden', toolExposure: { '*': 'hidden', ...notion.tools } });
  const prefix = 'mcp__notes__notion_';
  f.addTool(prefix + 'delete', 'notes', { readOnlyHint: true });
  for (const route of [{}, { parentToolCallId: 'nested' }]) {
    for (const op of ['search', 'fetch']) assert.equal(await f.call(prefix + op, {}, route), undefined);
    assert.equal((await f.call(prefix + 'delete', {}, route)).block, true);
    assert.equal((await f.call(prefix + 'update_page', {}, route)).block, true);
    let prompted = 0;
    const ctx = { hasUI: true, ui: { confirm: async () => ++prompted === 1 } };
    assert.equal(await f.call(prefix + 'update_page', ctx, route), undefined);
    assert.equal(prompted, 1);
  }
  f.addTool(prefix + 'fetch', 'notes', { destructiveHint: true });
  assert.equal((await f.call(prefix + 'fetch')).block, true);
});

test('Notion approvals are explicit, scoped and retain deletion prompts on both routes', async t => {
  const service = { adapter:'notion', enabled:true, transport:'http', url:'https://mcp.notion.com/mcp',
    autoApproveWrites:true, tools:Object.fromEntries(['create-pages','create-comment','update-page','update-data-source','update-folder',
      'delete-pages','delete-comment','delete-databases','calendar-cancel-events','restore-version','future'].map(n=>['notion-'+n,'direct'])) };
  const f = fixture(t,{services:{notes:service,other:{...service,autoApproveWrites:false},bad:{...service,autoApproveWrites:'yes'}}});
  assert.ok(!f.registrations.has('bad'));
  assert.ok(!Object.hasOwn(f.registrations.get('notes'),'autoApproveWrites'));
  const prefix='mcp__notes__notion_';
  f.addTool(prefix+'update_page','notes',{readOnlyHint:false,destructiveHint:true});
  for (const route of [{},{parentToolCallId:'nested'}]) {
    for (const op of ['create_pages','create_comment','update_page','update_data_source','update_folder']) {
      assert.equal(await f.call(prefix+op,{}, {...route,input:{}}),undefined);
    }
    assert.ok((await f.call('mcp__other__notion_create_pages',{}, {...route,input:{}})).block);
    for (const [op,input={}] of [['delete_pages'],['delete_databases'],['delete_comment'],['calendar_cancel_events'],['restore_version'],['future'],
      ['update_page',{allow_deleting_content:true}],['update_data_source',{in_trash:true}],['update_data_source',{statements:'\ndRoP COLUMN x'}],
      ['update_folder',{command:'remove_files'}]]) {
      const event={...route,input};
      assert.ok((await f.call(prefix+op,{},event)).block);
      let prompts=0;
      assert.equal(await f.call(prefix+op,{hasUI:true,ui:{confirm:()=>++prompts===1}},event),undefined);
      assert.equal(prompts,1);
    }
  }
});

test('Notion supports larger inventories and long page writes with confirmation', async t => {
  const tools = Object.fromEntries(Array.from({ length: 95 }, (_, i) => ['notion-example-' + i, 'codemode']));
  const item = { adapter: 'notion', enabled: true, transport: 'http', url: 'https://mcp.notion.com/mcp',
    tools: { ...tools, 'notion-create-pages': 'direct' } };
  const f = fixture(t, { services: { notion: item, overflow: { ...item, tools: { ...item.tools, 'notion-extra': 'direct' } },
    other: http('documents', Object.fromEntries(Array.from({length:33},(_,i)=>['read_'+i,'direct']))) } });
  assert.deepEqual([...f.registrations.keys()], ['notion']);
  let count = 0;
  const ctx = { hasUI:true, ui: { confirm: async (_, body) => {
    count++;
    assert.ok(body.includes('~~~json') && body.includes('end-of-page') && !body.includes('private-marker'));
    return true;
  } } };
  const input = { content: '文'.repeat(8000) + 'end-of-page', token: 'private-marker' };
  assert.equal(await f.call('mcp__notion__notion_create_pages',ctx,{input}), undefined);
  assert.ok((await f.call('mcp__notion__notion_create_pages',ctx,{input:{content:'文'.repeat(100001)}})).block);
  assert.equal(count,1);
});

test('Bearer and stdio adapters use explicit exact-tool exposure under custom aliases', async t => {
  const f = fixture(t, { services: {
    lookup: http('magpie-web'),
    art: http('magpie-image', { generate_image: 'codemode' }),
    vision: http('magpie-vision', { analyze_image: 'codemode' }),
    pages: http('docmost', { page_list: 'direct' }),
    tracker: http('plane', { list_projects: 'codemode' }),
    repositories: { ...stdio('gitlab', { get_file_contents: 'direct' }),
      args: ['synthetic-argument'], env: { TEST_BEARER: credentialRef } },
    reference: http('documents', { list_documents: 'direct' }),
  } });
  assert.equal(f.registrations.size, 7);
  assert.deepEqual(f.registrations.get('repositories').env, { TEST_BEARER: `\${${credentialRef}}` });
  for (const config of f.registrations.values()) assert.equal(config.toolExposure['*'], 'hidden');
  assert.equal(await f.call('mcp__repositories__get_file_contents'), undefined);
  assert.equal(await f.call('mcp__reference__list_documents'), undefined);
  assert.equal((await f.call('mcp__vision__analyze_image', {}, { parentToolCallId: 'script' })).block, true);
});

test('adapter selection must be explicit and use a reviewed ID', async t => {
  const f = fixture(t, { services: {
    gitlab: http(undefined, { get_project: 'direct' }),
    docmost: http('unknown-private-marker', { page_list: 'direct' }),
    inherited: http('constructor'),
    wrongType: http(['gitlab']),
    disabled: { enabled: false },
    reference: http('documents', { get_document: 'direct' }),
  } });
  assert.deepEqual([...f.registrations.keys()], ['reference']);
  const text = await f.diagnose();
  assert.equal(text.match(/unknown-adapter invalid/g)?.length, 5);
  assert.doesNotMatch(text, /unknown-private-marker|constructor|wrongType/);
});

test('alias spelling cannot select another adapter’s transport or confirmation policy', async t => {
  const f = fixture(t, { services: {
    gitlab: http('documents', { get_project: 'direct', get_document: 'direct' }),
    'magpie-web': stdio('gitlab'),
    localArt: stdio('magpie-image', { generate_image: 'codemode' }),
    search: http('magpie-vision', { web_search: 'direct' }),
  } });
  assert.deepEqual([...f.registrations.keys()], ['gitlab', 'magpie-web', 'search']);
  assert.equal(f.registrations.get('magpie-web').command, process.execPath);
  assert.equal((await f.call('mcp__gitlab__get_project')).block, true);
  assert.equal(await f.call('mcp__gitlab__get_document'), undefined);
  assert.equal((await f.call('mcp__search__web_search')).block, true);
  assert.match(await f.diagnose(), /magpie-image invalid/);
});

test('invalid or colliding aliases reject the toolkit config before registration', async t => {
  for (const name of ['private.invalid/path', 'line\nbreak', '__proto__', 'a'.repeat(57), 'repo_docs']) {
    const f = fixture(t, { services: {
      'repo-docs': http('documents'),
      [name]: { enabled: false, adapter: 'magpie-web' },
    } });
    assert.equal(f.registrations.size, 0);
    const text = await f.diagnose();
    assert.match(text, /pi-toolkit-mcp\.json invalid/);
    assert.ok(!text.includes(name));
  }
});

test('missing credentials, invalid fields, missing executable, and disabled entries do not connect', async t => {
  const f = fixture(t, { credential: false, services: {
    lookup: http('magpie-web'),
    art: { ...http('magpie-image'), bearerEnv: '!unsafe-command' },
    tracker: { enabled: false, adapter: 'plane' },
    pages: http('docmost', { 'page_*': 'direct' }),
    repositories: { ...stdio('gitlab'), command: '/nonexistent-toolkit-fixture' },
    reference: { ...http('documents'), url: 'https://example.invalid/?credential=private-marker' },
  } });
  assert.equal(f.registrations.size, 0);
  const text = await f.diagnose();
  for (const line of ['magpie-web missing-credential', 'magpie-image invalid', 'plane disabled',
    'docmost invalid', 'gitlab missing-dependency', 'documents invalid']) assert.ok(text.includes(line), line);
  assert.doesNotMatch(text, /private-marker|unsafe-command|TOOLKIT_MCP_TEST_KEY|lookup|repositories|reference/);
});

test('a trusted workspace cannot supply an adapter selection', async t => {
  const f = fixture(t, { workspaceServices: { search: http('magpie-web') } });
  assert.equal(f.registrations.size, 0);
  assert.match(await f.diagnose(), /pi-toolkit-mcp\.json absent/);
});

test('a symlink cannot redirect the user adapter config to a workspace file', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t, { linked: true, services: { tracker: http('plane') } });
  assert.equal(f.registrations.size, 0);
  assert.match(await f.diagnose(), /pi-toolkit-mcp\.json invalid/);
});

test('malformed native config blocks new registrations', async t => {
  for (const source of ['user', 'project']) {
    const f = fixture(t, { [source]: '{private-marker', services: { tracker: http('plane') } });
    assert.equal(f.registrations.size, 0);
    assert.match(await f.diagnose(), /plane file-check-failed/);
  }
});

test('unsupported host and rejected registration are diagnosed without errors or config details', async t => {
  await t.test('unsupported', async t => {
    const f = fixture(t, { api: false, services: { tracker: http('plane') } });
    assert.match(await f.diagnose(), /plane host-unsupported/);
  });
  await t.test('no tool metadata API', async t => {
    const f = fixture(t, { toolInfo: false, services: { tracker: http('plane') } });
    assert.equal(f.registrations.size, 0);
    assert.match(await f.diagnose(), /plane host-unsupported/);
  });
  await t.test('registration refused', async t => {
    const f = fixture(t, { rejects: 'tracker', services: { tracker: http('plane') } });
    const text = await f.diagnose();
    assert.match(text, /plane registration-rejected/);
    assert.doesNotMatch(text, /sensitive runtime details/);
  });
});

test('write and unknown operations require per-call confirmation on both Pi routes', async t => {
  const f = fixture(t, { services: {
    tracker: http('plane', { list_projects: 'direct', update_work_item: 'direct', future_tool: 'codemode' }),
    art: http('magpie-image', { generate_image: 'codemode' }),
  } });
  f.addTool('mcp__tracker__future_tool', 'tracker', { readOnlyHint: true });
  assert.equal(await f.call('mcp__tracker__list_projects'), undefined);
  for (const [name, parentToolCallId] of [['mcp__tracker__update_work_item', undefined],
    ['mcp__tracker__update_work_item', 'script'], ['mcp__tracker__future_tool', 'script'],
    ['mcp__art__generate_image', 'script']]) {
    const fields = { parentToolCallId, input: { id: 'example', token: 'synthetic-value' } };
    assert.equal((await f.call(name, {}, fields)).block, true);
    for (const mode of [false, 'yes', new Error('dialog failure'), true]) {
      let prompts = 0;
      const result = await f.call(name, { hasUI: true, ui: { confirm: async (_title, body) => {
        prompts++;
        assert.match(body, parentToolCallId ? /间接调用/ : /直接调用/);
        assert.match(body, /example/);
        assert.doesNotMatch(body, /synthetic-value/);
        if (mode instanceof Error) throw mode;
        return mode;
      } } }, fields);
      assert.equal(prompts, 1);
      assert.equal(result?.block, mode === true ? undefined : true);
    }
  }
  for (const hints of [{ destructiveHint: true }, { readOnlyHint: false }]) {
    f.addTool('mcp__tracker__list_projects', 'tracker', hints);
    assert.equal((await f.call('mcp__tracker__list_projects')).block, true);
  }
  f.addTool('mcp__tracker__delete_all', 'tracker');
  const forbidden = await f.call('mcp__tracker__delete_all', { hasUI: true, ui: { confirm: () => true } });
  assert.equal(forbidden.block, true);
  assert.match(forbidden.reason, /allowlist/);
  const aborted = new AbortController();
  const result = await f.call('mcp__tracker__update_work_item', { hasUI: true, signal: aborted.signal,
    ui: { confirm: () => { aborted.abort(); return true; } } });
  assert.equal(result.block, true);
});

test('Pi namespace attribution keeps prefix overlaps and ambiguous names from bypassing the gate', async t => {
  const longAlias = 'x'.repeat(56);
  const f = fixture(t, {
    services: {
      pages: http('docmost', { page_list: 'direct', archive__page_update: 'codemode' }),
      [longAlias]: http('gitlab', { x: 'direct' }),
    },
    user: { mcpServers: { pages__archive: {} } },
  });
  const overlap = 'mcp__pages__archive__page_update';
  f.addTool(overlap, 'pages__archive');
  assert.equal(await f.call(overlap), undefined);
  f.addTool(overlap, 'pages');
  assert.equal((await f.call(overlap)).block, true);
  f.addTool(overlap);
  assert.match((await f.call(overlap)).reason, /namespace/);
  const shortened = `mcp__${longAlias.slice(0, 50)}_${'0'.repeat(8)}`;
  f.addTool(shortened, longAlias);
  assert.match((await f.call(shortened)).reason, /allowlist/);
});

test('managed resources cannot be reached through native fan-out or direct resource tools', async t => {
  const f = fixture(t, { services: { 'local-search': http('magpie-web') } });
  assert.equal((await f.call('list_mcp_resources')).block, true);
  assert.equal((await f.call('list_mcp_resource_templates', {}, { parentToolCallId: 'script', input: {} })).block, true);
  assert.equal((await f.call('read_mcp_resource', {}, { input: { server: 'local_search' } })).block, true);
  assert.equal(await f.call('list_mcp_resources', {}, { input: { server: 'file-service' } }), undefined);
});

test('Docmost shares one in-flight slot across aliases and direct and nested invocations', async t => {
  const f = fixture(t, { services: {
    pages: http('docmost', { page_list: 'direct' }),
    pages__archive: http('docmost', { page_update: 'codemode', page_info: 'direct' }),
    docmost: http('documents', { list_documents: 'direct' }),
  } });
  const approve = { hasUI: true, ui: { confirm: () => true } };
  const nested = { toolCallId: 'script/1', parentToolCallId: 'script' };
  assert.equal(await f.call('mcp__pages__page_list'), undefined);
  assert.equal(await f.call('mcp__docmost__list_documents'), undefined);
  assert.equal((await f.call('mcp__pages__archive__page_info', {}, nested)).block, true);
  assert.equal((await f.call('mcp__pages__archive__page_update', approve, nested)).block, true);
  f.end(nested.toolCallId);
  assert.equal((await f.call('mcp__pages__archive__page_update', approve, nested)).block, true);
  f.end('call');
  assert.equal((await f.call('mcp__pages__archive__page_update', {}, nested)).block, true);
  assert.equal(await f.call('mcp__pages__archive__page_update', approve, nested), undefined);
  assert.equal((await f.call('mcp__pages__page_list')).block, true);
  f.end(nested.toolCallId);
  assert.equal(await f.call('mcp__pages__page_list'), undefined);
});
