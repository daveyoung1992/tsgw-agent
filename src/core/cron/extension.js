import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const object = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const text = { type: 'string', minLength: 1 };
const choice = (...values) => ({ type: 'string', enum: values });
const positive = { type: 'integer', minimum: 1 };
const seconds = { type: 'integer', minimum: 60 };
const task = { id: text, revision: positive };
const binding = object({ mode: choice('source', 'auto', 'session'), sessionId: text }, ['mode']);
const editable = {
  name: { ...text, maxLength: 100 },
  schedule: object({ kind: choice('interval'), seconds: { ...seconds, maximum: 31536000 } }),
  executor: object({ kind: choice('probe'), ref: text }),
  policy: object({
    notify: choice('on_change'),
    recovery: { type: 'boolean' },
    repeatAfterSeconds: { anyOf: [seconds, { type: 'null' }] },
  }),
};
const draft = { projectId: text, ...editable, binding };
const create = object(draft, ['name', 'projectId', 'schedule', 'executor']);
const byId = object({ id: text });
const previewTask = object(task, ['id']);
const versioned = object(task);
const operations = {
  list: ['列出周期任务和当前项目允许的检查项，创建前先查此目录。', object({})],
  health: ['查看周期任务服务的健康与维护状态。', object({})],
  get: ['查看任务详情、通知绑定和最新 revision。', byId],
  history: ['查看任务的运行历史与异常原因。', byId],
  create: [
    '仅在用户明确要求重复检查时创建。使用目录中的 projectId 和检查 ref，默认异常通知当前会话，正常静默。单次提醒用 Wakeup。',
    create,
  ],
  update: [
    '只传需修改的字段和当前 id、revision。修改通知策略时传完整 policy。',
    object({ ...task, ...editable }, ['id', 'revision']),
  ],
  pause: ['暂停后续周期检查。', versioned],
  resume: ['恢复已暂停的周期检查。', versioned],
  run: ['立即检查一次，可能按策略发送通知。仅测试请用 cron_preview。', versioned, 'runNow'],
  remove: ['确认后删除周期任务，保留已发消息。', versioned],
  preview: [
    '试跑但不通知。传已有任务 id 即可，或传与 cron_create 相同的草稿字段。',
    object({ ...task, ...draft }, []),
  ],
  rebind: ['按用户指定更改通知绑定，session 模式需要同项目 sessionId。', object({ ...task, binding })],
  resolve_delivery: [
    '核实未决投递。仅确定未发才重试，关闭需用户明确接受漏报风险。',
    object({
      ...task,
      deliveryId: text,
      decision: choice('retry', 'close'),
      reason: { ...text, maxLength: 200 },
    }),
    'resolveDelivery',
  ],
};
const reads = new Set(['list', 'health', 'get', 'history']);
const help = [
  '/cron 或 /cron list 查看任务和可用检查，/cron health 查看服务状态',
  '/cron <任务ID> 或 /cron get <任务ID> 查看详情',
  '/cron history <任务ID> 查看历史，/cron preview <任务ID> 试跑且不通知',
  '/cron create <项目ID> <检查名> <间隔秒数> <任务名称> 默认异常通知本会话',
  '/cron pause|resume|run|remove <任务ID> <版本号> 依次为暂停、恢复、立即检查（可能通知）、删除',
  '/cron update {"id":"任务ID","revision":1,"schedule":{"kind":"interval","seconds":600}}',
  '/cron rebind {"id":"任务ID","revision":1,"binding":{"mode":"source"}}',
  '/cron resolve_delivery {"id":"任务ID","revision":1,"deliveryId":"投递ID","decision":"retry","reason":"已核实未发"}',
  '所有操作均可使用对应 cron_ 工具的 JSON 参数。',
].join('\n');

class InputError extends Error {}

// 命令不经过 SDK 的参数校验，两个入口都按工具声明检查嵌套字段。
function check(schema, value, path = '参数') {
  if (schema.anyOf) {
    if (value === null) return;
    return check(schema.anyOf[0], value, path);
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError(`${path} 应为对象。`);
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) throw new InputError(`缺少 ${path}.${key}。`);
    }
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new InputError(`${path} 含未支持的字段。`);
      check(schema.properties[key], field, `${path}.${key}`);
    }
    return;
  }
  if (
    schema.type === 'integer' &&
    Number.isSafeInteger(value) &&
    value >= schema.minimum &&
    value <= (schema.maximum ?? Infinity)
  )
    return;
  if (
    schema.type === 'string' &&
    typeof value === 'string' &&
    value.trim() &&
    value.length <= (schema.maxLength ?? Infinity) &&
    (!schema.enum || schema.enum.includes(value))
  )
    return;
  if (schema.type === 'boolean' && typeof value === 'boolean') return;
  throw new InputError(`${path} 无效。`);
}

function prepare(op, params, requestId) {
  const isDraft = op === 'create' || (op === 'preview' && !Object.hasOwn(params ?? {}, 'id'));
  check(isDraft ? create : op === 'preview' ? previewTask : operations[op][1], params);
  if (op === 'update' && !Object.keys(editable).some((key) => Object.hasOwn(params, key)))
    throw new InputError('请提供要修改的任务字段。');
  if (params.binding && (params.binding.mode === 'session') !== Object.hasOwn(params.binding, 'sessionId'))
    throw new InputError('session 模式必须提供 sessionId，其他模式请省略此字段。');
  const input = isDraft
    ? {
        policy: { notify: 'on_change', recovery: false, repeatAfterSeconds: null },
        binding: { mode: 'source' },
        ...params,
      }
    : { ...params };
  if (!reads.has(op)) {
    check(text, requestId, '请求 ID');
    // 部分模型会将工具调用 ID 和响应条目 ID 用竖线拼接，宿主只接受有限字符。
    input.requestId = /^[\w:.-]{1,160}$/.test(requestId)
      ? requestId
      : createHash('sha256').update(requestId).digest('hex');
  }
  return input;
}

function parseCommand(args) {
  const [verb, ...words] = (args.trim() || 'list').split(/\s+/);
  const op = verb === 'runNow' ? 'run' : verb === 'resolveDelivery' ? 'resolve_delivery' : verb;
  if (!Object.hasOwn(operations, op)) {
    if (!words.length) return ['get', { id: verb }];
    throw new InputError(help);
  }
  const tail = args.trim().slice(verb.length).trim();
  if (tail.startsWith('{')) {
    try {
      return [op, JSON.parse(tail)];
    } catch {
      throw new InputError('JSON 参数格式错误。');
    }
  }
  if (op === 'create' && words.length >= 4) {
    const [projectId, ref, seconds, ...name] = words;
    return [
      op,
      {
        projectId,
        name: name.join(' '),
        schedule: { kind: 'interval', seconds: Number(seconds) },
        executor: { kind: 'probe', ref },
      },
    ];
  }
  if (['list', 'health'].includes(op) && !words.length) return [op, {}];
  if (['get', 'history', 'preview'].includes(op) && words.length === 1) return [op, { id: words[0] }];
  if (['pause', 'resume', 'run', 'remove', 'preview'].includes(op) && words.length === 2)
    return [op, { id: words[0], revision: Number(words[1]) }];
  throw new InputError(help);
}

function failure(error) {
  if (error instanceof InputError) return { status: 400, error: error.message };
  if (error?.name === 'AbortError') return { status: 499, error: '请求已中止。' };
  const messages = {
    400: '请求参数无效，请核对任务和检查目录。',
    403: '当前会话无权执行此操作。',
    404: '任务或检查项不存在，请重新查询。',
    409: '版本冲突、任务忙或存在未决投递，请先重新查询任务详情。',
    503: '周期任务服务不可用或正在维护。请先核实状态，勿重复提交。',
  };
  const status = Number(error?.status) || 503;
  return { status, error: messages[status] ?? '周期任务请求失败，请核实任务状态。' };
}

function taskSummary(t) {
  const next = t.enabled && t.nextDueAt != null ? new Date(t.nextDueAt).toISOString() : '—';
  const state =
    t.executorStatus === 'error'
      ? '无法检查'
      : t.businessStatus === 'healthy'
        ? '正常'
        : t.businessStatus === 'unhealthy'
          ? '异常'
          : '待检查';
  return `${t.name} · ${t.id} · 版本 ${t.revision} · ${t.enabled ? '已启用' : '已暂停'} · 下次 ${next} · ${state}`;
}

function commandResult(op, result) {
  if (op === 'list') {
    const lines = result.projects.map((p) => `项目 ${p.id} · ${p.cwd} · 检查 ${p.probes.join('、') || '无'}`);
    if (result.health?.error) lines.push(`服务异常 · ${result.health.error}`);
    if (result.health?.maintenance) lines.push('服务维护中，暂时无法提交变更。');
    if (!result.tasks.length) lines.push('暂无周期任务。');
    for (const t of result.tasks) lines.push(taskSummary(t));
    for (const d of result.pending ?? []) lines.push(`待处理通知 · ${d.taskId} · ${d.deliveryId} · ${d.state}`);
    for (const g of result.gaps ?? []) lines.push(`检查缺口 · ${g.taskId} · ${new Date(g.dueAt).toISOString()}`);
    return lines.join('\n');
  }
  if (op === 'create' && result.nextDueAt != null) {
    return [
      `${result.name} · ${result.projectId} · 按注册检查 ${result.executor.ref} 的规则每 ${result.schedule.seconds} 秒探测`,
      `首次检查 ${new Date(result.nextDueAt).toISOString()}（UTC）`,
      `通知会话 ${result.notificationSessionId ?? '首次需要通知时自动创建'} · 正常静默`,
      `暂停请用 /cron pause ${result.id} ${result.revision}`,
    ].join('\n');
  }
  if (op === 'run' && result.runId) return `已提交检查 ${result.runId}，请在任务历史中核实结果。`;
  if (op === 'remove' && result.removed) return `已删除周期任务 ${result.removed}。`;
  if (op !== 'get' && result.schedule && result.revision) return taskSummary(result);
  return JSON.stringify(result, null, 2);
}

export function registerCron(pi, agentDir) {
  try {
    const file = join(agentDir, 'pi-toolkit-cron.json');
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 262144) return;
    const config = JSON.parse(readFileSync(file, 'utf8'));
    if (config?.enabled !== true || (config.schemaVersion !== undefined && config.schemaVersion !== 1)) return;
  } catch {
    return;
  }

  let bridge;
  pi.on('session_start', (_, ctx) => {
    bridge = undefined;
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    if (
      !sessionId ||
      manager
        .getEntries?.()
        .some((e) => e.type === 'custom' && ['pi-web:side', 'pi-web:subagent'].includes(e.customType))
    )
      return;
    let accepting = true;
    try {
      pi.events?.emit('pi-web.cron-control.v1', {
        sessionId,
        accept(fn) {
          if (accepting && !bridge && typeof fn === 'function') bridge = { sessionId, fn };
        },
      });
    } catch {
      bridge = undefined;
    } finally {
      accepting = false;
    }
  });
  pi.on('session_shutdown', () => {
    bridge = undefined;
  });

  async function invoke(op, params, requestId, ctx, signal) {
    const current = bridge;
    if (!current || current.sessionId !== ctx.sessionManager.getSessionId())
      throw new InputError('当前会话未连接周期任务服务，请在支持此功能的 Pi Web 普通会话中使用。');
    const input = prepare(op, params, requestId);
    signal?.throwIfAborted();
    if (op === 'remove' || (op === 'resolve_delivery' && input.decision === 'close')) {
      const prompt =
        op === 'remove'
          ? `删除任务 ${input.id}（版本 ${input.revision}）并停止后续检查？已发送的消息会保留。`
          : `关闭投递 ${input.deliveryId} 并接受可能漏报的风险？此操作不会将通知标记为已送达。`;
      if (!(await ctx.ui?.confirm?.('确认周期任务操作', prompt))) throw new InputError('未确认，操作已取消。');
      signal?.throwIfAborted();
    }
    if (current !== bridge || current.sessionId !== ctx.sessionManager.getSessionId())
      throw new InputError('会话已切换，请重新查询。');
    return current.fn(operations[op][2] ?? op, input);
  }

  pi.registerCommand('cron', {
    description: '管理周期检查与异常通知，/cron help 查看用法',
    async handler(args, ctx) {
      if (args.trim() === 'help') return ctx.ui.notify(help, 'info');
      try {
        const [op, params] = parseCommand(args);
        const result = await invoke(op, params, randomUUID(), ctx);
        ctx.ui.notify(commandResult(op, result), 'info');
      } catch (error) {
        ctx.ui.notify(failure(error).error, 'warning');
      }
    },
  });
  for (const [op, [description, parameters]] of Object.entries(operations)) {
    pi.registerTool({
      name: `cron_${op}`,
      label: `周期任务 · ${op}`,
      description,
      parameters,
      exposure: 'model-only',
      executionMode: reads.has(op) ? 'parallel' : 'sequential',
      async execute(toolCallId, params, signal, _update, ctx) {
        try {
          const details = await invoke(op, params, toolCallId, ctx, signal);
          return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
        } catch (error) {
          const details = failure(error);
          return { isError: true, content: [{ type: 'text', text: details.error }], details };
        }
      },
    });
  }
}
