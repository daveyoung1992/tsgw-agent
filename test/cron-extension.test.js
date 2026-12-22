import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerCron } from '../src/core/cron/extension.js';

const draft = {
  name: '服务检查',
  projectId: 'ops',
  schedule: { kind: 'interval', seconds: 600 },
  executor: { kind: 'probe', ref: 'ready' },
};
const defaults = {
  policy: { notify: 'on_change', recovery: false, repeatAfterSeconds: null },
  binding: { mode: 'source' },
};
const task = { id: 'task-1', revision: 7 };
const delivery = { ...task, deliveryId: 'd1', decision: 'retry', reason: '核实未投递' };
const list = {
  agentEnabled: false,
  tasks: [],
  projects: [{ id: 'ops', cwd: '/project', probes: ['ready'] }],
};
const currentProject = { id: 'current', cwd: '/project', probes: [] };
const agentDraft = {
  name: '评论检查',
  projectId: currentProject.id,
  schedule: { kind: 'interval', seconds: 600 },
  executor: { kind: 'agent', prompt: '汇总需要决策的评论，发回原会话。' },
};
const page = '12345678-1234-4234-abcd-123456789abc';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cron-extension-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, listener) {
  const dir = directory(t);
  writeFileSync(join(dir, 'pi-toolkit-cron.json'), '{"enabled":true}', { mode: 0o600 });
  const tools = new Map(),
    commands = new Map(),
    hooks = new Map();
  const calls = [],
    sessions = [],
    messages = [],
    entries = [];
  let sessionId = 'ordinary';
  const ctx = {
    sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
    ui: { notify: (...args) => messages.push(args), confirm: async () => true },
  };
  const catalog = structuredClone(list);
  const control = async (action, input) => {
    calls.push([action, input]);
    if (action === 'list') return catalog;
    if (action === 'get') return catalog.tasks.find((t) => t.id === input.id) ?? { ...draft, ...task };
    return { ...input, ...task };
  };
  registerCron(
    {
      on: (name, handler) => hooks.set(name, handler),
      registerTool: (tool) => tools.set(tool.name, tool),
      registerCommand: (name, command) => commands.set(name, command),
      events: {
        emit(channel, request) {
          sessions.push([channel, request.sessionId]);
          if (listener) return listener(request, control);
          request.accept(control);
        },
      },
    },
    dir,
  );
  const start = () => hooks.get('session_start')({}, ctx);
  start();
  return {
    ctx,
    catalog,
    calls,
    sessions,
    messages,
    entries,
    start,
    tools,
    switchTo: (id) => {
      sessionId = id;
    },
    shutdown: () => hooks.get('session_shutdown')({}, ctx),
    command: (args) => commands.get('cron').handler(args, ctx),
    run: (name, params = {}, id = 'call_1', signal) =>
      tools.get(`cron_${name}`).execute(id, params, signal, undefined, ctx),
  };
}

function agentFixture(t, listener) {
  const f = fixture(t, listener);
  Object.assign(f.catalog, {
    agentEnabled: true,
    projects: [currentProject],
    tasks: [{ ...agentDraft, ...task }],
  });
  return f;
}

test('仅实例文件中明确开启时注册，缺失、损坏、禁用和未知版本都不影响聊天', (t) => {
  const dir = directory(t);
  for (const config of [
    null,
    '{',
    '{}',
    '{"enabled":false}',
    '{"enabled":"true"}',
    '{"enabled":true,"schemaVersion":2}',
  ]) {
    if (config) writeFileSync(join(dir, 'pi-toolkit-cron.json'), config);
    registerCron({ registerTool: assert.fail, registerCommand: assert.fail, on: assert.fail }, dir);
  }
});

test('只接受同步握手，拒绝迟到回调、子代理、侧聊、旧会话和已关闭的连接', async (t) => {
  let late;
  const f = fixture(t, ({ accept }, control) => {
    late = () => accept(control);
    return control;
  });
  late();
  assert.equal((await f.run('list')).isError, true);
  assert.deepEqual(f.calls, []);
  const g = fixture(t, ({ accept }, control) => {
    accept(null);
    accept(control);
    accept(assert.fail);
  });
  assert.deepEqual(g.sessions, [['pi-web.cron-control.v1', 'ordinary']]);
  for (const customType of ['pi-web:side', 'pi-web:subagent']) {
    g.entries[0] = { type: 'custom', customType };
    g.start();
    assert.equal((await g.run('list')).isError, true);
  }
  assert.equal(g.sessions.length, 1);
  g.entries.length = 0;
  g.switchTo('fork');
  g.start();
  assert.deepEqual((await g.run('list')).details, list);
  g.switchTo('other');
  assert.equal((await g.run('list')).isError, true);
  g.shutdown();
  g.switchTo('fork');
  assert.equal((await g.run('list')).isError, true);
  assert.deepEqual(g.calls, [['list', {}]]);
});

test('查询只发指定字段，创建直传任务定义并默认绑定来源，重复调用使用相同请求 ID', async (t) => {
  const f = fixture(t);
  for (const name of ['list', 'health', 'get', 'history']) {
    const input = ['get', 'history'].includes(name) ? { id: task.id } : {};
    const result = await f.run(name, input);
    assert.deepEqual(f.calls.at(-1), [name, input]);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  }
  for (let i = 0; i < 2; i++) {
    await f.run('create', draft);
    assert.deepEqual(f.calls.at(-1), ['create', { ...draft, ...defaults, requestId: 'call_1' }]);
  }
  const custom = {
    ...draft,
    policy: { notify: 'on_change', recovery: true, repeatAfterSeconds: 3600 },
    binding: { mode: 'auto' },
  };
  await f.run('create', custom, 'call_2');
  assert.deepEqual(f.calls.at(-1), ['create', { ...custom, requestId: 'call_2' }]);
  await f.run('create', draft, 'call|entry');
  const key = f.calls.at(-1)[1].requestId;
  assert.match(key, /^[\w:.-]{1,160}$/);
  await f.run('create', draft, 'call|entry');
  assert.equal(f.calls.at(-1)[1].requestId, key);
});

test('已有任务只需 ID 就能预览，草稿无需任务 ID，两者都传请求 ID', async (t) => {
  const f = fixture(t);
  await f.run('preview', { id: task.id }, 'test-1');
  await f.run('preview', draft, 'test-2');
  assert.deepEqual(f.calls, [
    ['get', { id: task.id }],
    ['preview', { ...task, requestId: 'test-1' }],
    ['preview', { ...draft, ...defaults, requestId: 'test-2' }],
  ]);
});

test('普通会话可用宿主自动列出的无探测项目，Agent 默认绑定来源、沿用策略且不回复', async (t) => {
  const f = agentFixture(t);
  f.ctx.ui.confirm = assert.fail;
  const result = await f.run('list');
  assert.equal(result.details.agentEnabled, true);
  assert.deepEqual(JSON.parse(result.content[0].text).projects, [currentProject]);
  assert.deepEqual(f.calls, [['list', {}]]);
  const created = await f.run('create', agentDraft);
  assert.ok(!created.isError);
  assert.deepEqual(f.calls.at(-1), [
    'create',
    {
      ...agentDraft,
      ...defaults,
      executor: { ...agentDraft.executor, allowReplies: false },
      requestId: 'call_1',
    },
  ]);
  assert.equal(Object.hasOwn(agentDraft.executor, 'allowReplies'), false);
  const policy = { notify: 'on_change', recovery: true, repeatAfterSeconds: 60 };
  const executor = { ...agentDraft.executor, prompt: '读'.repeat(4000), allowReplies: false };
  await f.run('update', { ...task, executor, policy }, 'edit');
  assert.deepEqual(f.calls.at(-1), ['update', { ...task, executor, policy, requestId: 'edit' }]);
  await f.run('run', task, 'manual');
  assert.deepEqual(f.calls.at(-1), ['runNow', { ...task, requestId: 'manual' }]);
  assert.match(f.tools.get('cron_run').description, /计费/);
});

test('旧宿主和关闭的 Agent 均不可创建，禁止伪造项目、工作目录或来源', async (t) => {
  const f = agentFixture(t);
  for (const flag of [false, 'true', undefined]) {
    if (flag === undefined) delete f.catalog.agentEnabled;
    else f.catalog.agentEnabled = flag;
    assert.equal((await f.run('list')).details.agentEnabled, false);
    assert.equal((await f.run('create', agentDraft)).isError, true);
  }
  f.catalog.agentEnabled = true;
  for (const fields of [
    { projectId: 'elsewhere' },
    { cwd: '/other' },
    { sourceSessionId: 'other' },
    { agentEnabled: true },
  ])
    assert.equal((await f.run('create', { ...agentDraft, ...fields })).isError, true);
  assert.ok(f.calls.every(([action]) => action === 'list'));
});

test('两种执行器字段互斥，命令和工具都校验提示、模型、仓库、页面及回复开关', async (t) => {
  const f = agentFixture(t);
  const { anyOf } = f.tools.get('cron_create').parameters.properties.executor;
  assert.deepEqual(
    anyOf.map((s) => s.required),
    [
      ['kind', 'ref'],
      ['kind', 'prompt'],
    ],
  );
  assert.equal(anyOf[1].properties.notionPages.maxItems, 8);
  assert.equal(anyOf[1].properties.allowReplies.default, false);
  assert.deepEqual(f.tools.get('cron_preview').parameters.properties.executor, anyOf[0]);
  for (const fields of [
    { prompt: '' },
    { prompt: '   ' },
    { prompt: '字'.repeat(4001) },
    { prompt: 1 },
    { prompt: 'a\0b' },
    { model: 'no-provider' },
    { model: 'provider/' },
    { model: 'a/ b' },
    { model: 'a//b' },
    { githubRepo: 'owner' },
    { githubRepo: 'a/b/c' },
    { githubRepo: '../repo' },
    { githubRepo: 'owner/..' },
    { notionPages: page },
    { notionPages: [null] },
    { notionPages: ['bad'] },
    { notionPages: Array(9).fill(page) },
    { allowReplies: 1 },
    { allowReplies: 'true' },
    { allowReplies: true, notionPages: [] },
    { ref: 'ready' },
    { kind: 'probe', ref: 'ready' },
    { kind: 'shell' },
  ]) {
    const bad = { ...agentDraft, executor: { ...agentDraft.executor, ...fields } };
    assert.equal((await f.run('create', bad)).details.status, 400);
    await f.command(`create ${JSON.stringify(bad)}`);
    assert.equal(f.messages.at(-1)[1], 'warning');
  }
  assert.equal((await f.run('update', { ...task, executor: { kind: 'agent' } })).isError, true);
  assert.deepEqual(f.calls, []);
});

test('Agent 预览拒绝草稿与已有 ID，600 秒下限覆盖只改周期或只换执行器', async (t) => {
  const f = agentFixture(t);
  const schedule = { kind: 'interval', seconds: 599 };
  for (const params of [agentDraft, { id: task.id }, task])
    assert.match((await f.run('preview', params)).details.error, /不支持预览/);
  await f.command('preview task-1');
  assert.match(f.messages.at(-1)[0], /不支持预览/);
  assert.equal((await f.run('create', { ...agentDraft, schedule })).isError, true);
  assert.equal((await f.run('update', { ...task, schedule })).isError, true);
  f.catalog.tasks[0] = { ...draft, ...task, projectId: currentProject.id, schedule };
  assert.equal((await f.run('update', { ...task, executor: agentDraft.executor })).isError, true);
  assert.ok(f.calls.every(([action]) => ['get', 'list'].includes(action)));
  assert.ok(!(await f.run('update', { ...task, schedule: { ...schedule, seconds: 60 } })).isError);
  assert.equal(f.calls.at(-1)[0], 'update');
});

test('允许回复需明确确认范围，取消、缺少确认界面或切换会话均不写入', async (t) => {
  const f = agentFixture(t);
  const executor = {
    ...agentDraft.executor,
    model: 'provider/group/model-v2',
    githubRepo: 'org/project.js',
    notionPages: Array.from({ length: 8 }, (_, i) => page.slice(0, -1) + i),
    allowReplies: true,
  };
  executor.notionPages[0] = executor.notionPages[0].replaceAll('-', '');
  const create = { ...agentDraft, executor };
  f.ctx.ui.confirm = undefined;
  assert.equal((await f.run('create', create)).isError, true);
  f.ctx.ui.confirm = async () => false;
  await f.command(`create ${JSON.stringify(create)}`);
  assert.match(f.messages.at(-1)[0], /未确认/);
  f.ctx.ui.confirm = async () => {
    f.start();
    return true;
  };
  assert.equal((await f.run('update', { ...task, executor })).isError, true);
  assert.ok(f.calls.every(([action]) => action === 'list'));
  let confirmation;
  f.ctx.ui.confirm = async (_, prompt) => {
    confirmation = prompt;
    return true;
  };
  await f.run('create', create);
  assert.match(confirmation, /已读评论.*决策.*原会话/);
  assert.ok(confirmation.includes(executor.githubRepo) && confirmation.includes(executor.notionPages[7]));
  assert.deepEqual(f.calls.at(-1), ['create', { ...create, ...defaults, requestId: 'call_1' }]);
});

test('读取目录期间会话切换或请求中止时不会继续创建', async (t) => {
  const controller = new AbortController();
  const f = agentFixture(t, ({ accept }, control) =>
    accept(async (action, input) => {
      const result = await control(action, input);
      controller.abort();
      return result;
    }),
  );
  assert.equal((await f.run('create', agentDraft, 'aborted', controller.signal)).details.status, 499);
  assert.deepEqual(f.calls, [['list', {}]]);
  const g = agentFixture(t, ({ accept }, control) =>
    accept(async (action, input) => {
      g.switchTo('other');
      return control(action, input);
    }),
  );
  assert.match((await g.run('create', agentDraft)).details.error, /会话已切换/);
  assert.deepEqual(g.calls, [['list', {}]]);
});

test('Agent 命令展示启用状态、计费、回复范围和暂停入口，手动运行也提示计费', async (t) => {
  const f = agentFixture(t, ({ accept }, control) =>
    accept(async (action, input) => {
      const result = await control(action, input);
      if (action === 'create') return { ...result, nextDueAt: 600000, notificationSessionId: 'ordinary' };
      if (action === 'runNow') return { runId: 'manual-id' };
      return result;
    }),
  );
  await f.command('list');
  assert.match(f.messages.at(-1)[0], /current.*检查 无\nAgent 已启用/);
  await f.command(`create ${JSON.stringify(agentDraft)}`);
  const receipt = f.messages.at(-1)[0];
  assert.match(receipt, /Agent.*600.*计费/);
  assert.match(receipt, /不自动回复.*原会话/);
  assert.match(receipt, /00:10:00.*UTC/);
  assert.match(receipt, /\/cron pause task-1 7/);
  assert.doesNotMatch(receipt, /undefined|注册检查/);
  await f.command('run task-1 7');
  assert.match(f.messages.at(-1)[0], /manual-id.*手动.*计费/);
});

test('所有任务变更携带版本和工具调用 ID，立即执行与投递处理映射到宿主动作', async (t) => {
  const f = fixture(t);
  for (const [tool, input, action = tool] of [
    ['update', { ...task, name: '新名称' }],
    ['pause', task],
    ['resume', task],
    ['run', task, 'runNow'],
    ['rebind', { ...task, binding: { mode: 'session', sessionId: 'other' } }],
    ['resolve_delivery', delivery, 'resolveDelivery'],
    ['remove', task],
  ]) {
    const requestId = 'call_' + tool;
    await f.run(tool, input, requestId);
    assert.deepEqual(f.calls.at(-1), [action, { ...input, requestId }]);
    const { revision, ...missing } = input;
    assert.equal((await f.run(tool, missing)).isError, true);
  }
  assert.equal(f.calls.length, 7);
  assert.equal(f.tools.size, 13);
});

test('拒绝伪造来源、越权字段、非法参数及已中止请求，命令不能绕过工具校验', async (t) => {
  const f = fixture(t);
  for (const [op, input] of [
    ['list', { projectId: 'other' }],
    ['create', { ...draft, sourceSessionId: 'fake' }],
    ['create', { ...draft, cwd: '/elsewhere' }],
    ['create', { ...draft, requestId: 'fake' }],
    ['create', { ...draft, executor: { ...draft.executor, path: '/other' } }],
    ['create', { ...draft, schedule: { kind: 'interval', seconds: 59 } }],
    ['update', task],
    ['pause', { ...task, revision: '7' }],
    ['rebind', { ...task, binding: { mode: 'source', sessionId: 'fake' } }],
    ['resolve_delivery', { ...delivery, decision: 'delivered' }],
    ['preview', { id: task.id, ...draft }],
  ])
    assert.equal((await f.run(op, input)).isError, true);
  await f.command('pause {"id":"task-1","revision":7,"requestId":"fake"}');
  await f.command('beginDrain {"updateId":"fake"}');
  await f.command('create {');
  assert.equal((await f.run('pause', task, 'call', AbortSignal.abort())).isError, true);
  assert.deepEqual(f.calls, []);
});

test('删除与关闭投递需要确认，确认期间切换会话不会向旧连接写入', async (t) => {
  const f = fixture(t);
  f.ctx.ui.confirm = async () => false;
  await f.command('remove task-1 7');
  assert.equal((await f.run('resolve_delivery', { ...delivery, decision: 'close' })).isError, true);
  f.ctx.ui.confirm = async () => {
    f.start();
    return true;
  };
  assert.equal((await f.run('remove', task)).isError, true);
  assert.deepEqual(f.calls, []);
});

test('命令展示目录、支持告警详情链接、快捷参数与 JSON，按次生成写请求 ID', async (t) => {
  const f = fixture(t);
  await f.command('help');
  assert.match(f.messages.at(-1)[0], /\/cron create/);
  await f.command('');
  assert.match(f.messages.at(-1)[0], /ops.*ready/);
  await f.command('task-1');
  assert.deepEqual(f.calls, [
    ['list', {}],
    ['get', { id: task.id }],
  ]);
  for (const [args, action, input] of [
    ['create ops ready 600 服务检查', 'create', { ...draft, ...defaults }],
    ['pause task-1 7', 'pause', task],
    ['run task-1 7', 'runNow', task],
    ['preview task-1', 'preview', task],
    ['update {"id":"task-1","revision":7,"name":"新 任务"}', 'update', { ...task, name: '新 任务' }],
  ]) {
    await f.command(args);
    const requestId = f.calls.at(-1)[1].requestId;
    assert.ok(requestId);
    assert.deepEqual(f.calls.at(-1), [action, { ...input, requestId }]);
  }
  const writes = f.calls.slice(2).filter(([action]) => action !== 'get');
  assert.equal(new Set(writes.map(([, input]) => input.requestId)).size, 5);
});

test('创建回执标注首次 UTC 时间、绑定和暂停入口，列表区分无法检查与服务异常', async (t) => {
  const created = { ...draft, ...task, nextDueAt: 600000, enabled: true, notificationSessionId: 'ordinary' };
  const f = fixture(t, ({ accept }) =>
    accept(async (action) =>
      action === 'create'
        ? created
        : {
            ...list,
            tasks: [{ ...created, businessStatus: 'healthy', executorStatus: 'error' }],
            pending: [{ taskId: task.id, deliveryId: 'd1', state: 'unknown' }],
          },
    ),
  );
  await f.command('create ops ready 600 服务检查');
  const receipt = f.messages.at(-1)[0];
  assert.match(receipt, /00:10:00.*UTC/);
  assert.match(receipt, /ordinary/);
  assert.match(receipt, /\/cron pause task-1 7/);
  await f.command('list');
  assert.match(f.messages.at(-1)[0], /无法检查/);
  assert.match(f.messages.at(-1)[0], /d1.*unknown/);
});

test('宿主冲突和维护返回结构化错误，不泄漏异常原文或自动重试', async (t) => {
  let count = 0;
  const f = fixture(t, ({ accept }) =>
    accept(async () => {
      throw Object.assign(new Error('私密异常'), { status: ++count === 1 ? 409 : 503 });
    }),
  );
  const result = await f.run('pause', task);
  assert.equal(result.isError, true);
  assert.equal(result.details.status, 409);
  assert.match(result.content[0].text, /冲突/);
  await f.command('list');
  assert.equal(f.messages[0][1], 'warning');
  assert.doesNotMatch(JSON.stringify([result, f.messages]), /私密异常/);
  assert.equal(count, 2);
});
