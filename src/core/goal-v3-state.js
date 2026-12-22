import { validateItems } from './goal-panel.js';
import { validateReview } from './goal-review.js';
import {
  ENTRY,
  budgetUsed,
  checkedText,
  create,
  current,
  defaults,
  parseCommand,
  snapshot,
} from './goal-state.js';

const V2 = 'toolkit:goal:v2';
export const V3 = 'toolkit:goal:v3';
const minute = 60_000;
const day = 1440 * minute;
const resources = ['deadline', 'budget', 'turns', 'rounds'];
const counter = (n) => Number.isSafeInteger(n) && n >= 0;
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const identifier = (v) =>
  typeof v === 'string' && !v.startsWith('--') && v.length > 0 && !/[\s\p{Cc}]/u.test(v);

function timestamp(ms) {
  if (!counter(ms) || ms > 8.64e15) throw Error('Goal 时间戳无效。');
  return ms;
}

function duration(ms) {
  if (!Number.isSafeInteger(ms) || ms < minute || ms > day || ms % minute !== 0)
    throw Error('--deadline 需要 1 分钟至 24 小时的整数时长，例如 15m 或 2h。');
  return ms;
}

export function parse(args) {
  if (typeof args !== 'string') throw Error('Goal 命令必须是文本。');
  const input = args.trim();
  const verb = /^(start|resume|clear|confirm|reconcile)(?=\s|$)/i.exec(input);
  const action = verb ? verb[1].toLowerCase() : 'start';
  let text = verb ? input.slice(verb[0].length).trimStart() : input;
  if (action === 'reconcile') {
    if (!identifier(text)) throw Error('请用 /goal reconcile <目标ID> 核对未决动作。');
    return { action, options: {}, id: text };
  }
  if (action === 'confirm') {
    if (!identifier(text)) throw Error('请用 /goal confirm <编号> 确认单个事项。');
    return { action, options: {}, code: text };
  }
  if (action === 'clear') {
    const flag = /^--id(?:=|\s+)/.exec(text);
    if (!flag) return parseCommand(input);
    const id = text.slice(flag[0].length);
    if (!identifier(id)) throw Error('请用 /goal clear --id <目标ID> 指定单个目标。');
    return { action, options: {}, id };
  }

  // Strip only a leading deadline. Keep the verb explicit so a body like
  // "--deadline 1m pause" cannot become a pause command. Leave -- to v1.
  const ordinary = [];
  let durationMs;
  const checks = [];
  const prefix =
    /^--(?:(manual)|require-tool(?:=|\s+)([a-zA-Z][\w.-]{0,95})|(?:rounds|budget|turns)(?:=|\s+)\d+|deadline(?:=|\s+)(\d+)([mh]))(?=\s|$)/;
  for (let match = prefix.exec(text); match; match = prefix.exec(text)) {
    const [raw, manual, tool, count, unit] = match;
    if (tool || manual) {
      const id = tool ? 'receipt:' + tool : 'owner';
      if (action !== 'start' || checks.some((c) => c.id === id) || checks.length >= 32)
        throw Error('新增验收项仅可在启动时设置且不能重复。');
      checks.push({
        id,
        kind: tool ? 'tool' : 'manual',
        label: tool ? '本轮成功调用 ' + tool : '用户确认本次交付',
      });
    } else if (!unit) ordinary.push(raw);
    else {
      if (durationMs !== undefined) throw Error('--deadline 不能重复。');
      durationMs = duration(Number(count) * (unit === 'h' ? 60 : 1) * minute);
    }
    text = text.slice(raw.length).trimStart();
  }
  if (durationMs === undefined && !checks.length) return parseCommand(input);
  return {
    ...parseCommand([action, ...ordinary, text].join(' ')),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(checks.length ? { checks } : {}),
  };
}

function validate(g, type) {
  if (
    !record(g) ||
    !identifier(g.id) ||
    !counter(g.revision) ||
    !g.revision ||
    typeof g.event !== 'string' ||
    !g.event.trim()
  )
    throw Error('Goal 记录异常。');
  timestamp(g.updatedAt);
  const cleared = g.status === 'cleared';
  if (cleared !== (g.event === 'cleared')) throw Error('Goal 清除标记异常。');
  if (type === ENTRY) {
    if (g.schema !== undefined && g.schema !== 1) throw Error('Goal v1 版本异常。');
    if (cleared) return null; // v1 writes only identity, revision, time and the clear marker.
  } else {
    if (
      g.schema !== (type === V2 ? 2 : 3) ||
      !counter(g.attempts) ||
      !counter(g.cancelled) ||
      ((type === V3 || g.transportMeasured !== undefined) && typeof g.transportMeasured !== 'boolean')
    )
      throw Error('Goal 版本或计量异常。');
    if (
      !Array.isArray(g.limits) ||
      !g.limits.every((key) => resources.includes(key)) ||
      new Set(g.limits).size !== g.limits.length
    )
      throw Error('Goal 触限项异常。');
    if (type === V2 || g.deadlineAt !== null) {
      if (!timestamp(g.deadlineAt) || g.deadlineAt - g.updatedAt > day) throw Error('Goal 截止时间异常。');
    }
  }
  if (!['progress', 'checkpoint', 'reason', 'evidence'].every((key) => typeof g[key] === 'string'))
    throw Error('Goal 文本字段异常。');
  if (type === V3) {
    if (
      !counter(g.contentRevision) ||
      !g.contentRevision ||
      !Array.isArray(g.pendingActions) ||
      !Array.isArray(g.checks) ||
      typeof g.result !== 'string' ||
      g.result.length > 4000 ||
      g.evidence.length > 1200 ||
      (g.observations !== null && !record(g.observations)) ||
      (g.review !== null && !record(g.review))
    )
      throw Error('Goal v3 状态异常。');
    validateReview(g);
    const items = validateItems(g.items);
    if (g.status === 'complete' && (g.needsIntegration || items.some((item) => !item.done)))
      throw Error('必需清单尚未完成。');
    if (g.elapsedMs !== undefined && !counter(g.elapsedMs)) throw Error('Goal 累计时间无效。');
    if (g.activeSince != null) timestamp(g.activeSince);
    if (g.inputTokens !== undefined || g.outputTokens !== undefined) {
      const unknown = g.inputTokens === null && g.outputTokens === null;
      if (
        !unknown &&
        (!counter(g.inputTokens) || !counter(g.outputTokens) || g.inputTokens + g.outputTokens !== g.used)
      )
        throw Error('Goal 输入输出计量异常。');
    }
    if (g.status === 'complete' && (!g.result.trim() || !g.evidence.trim()))
      throw Error('Goal 交付或证据缺失。');
    if ((cleared || g.status === 'complete') && g.pendingActions.length) throw Error('目标仍有待核查动作。');
  }
  // v2 and v3 clear with full snapshots. Validate their common fields even
  // though the legacy reader normally skips tombstones.
  const data = cleared ? { ...g, status: 'paused' } : g;
  current([{ type: 'custom', customType: ENTRY, data }]);
  return cleared ? null : g;
}

export function readBranch(branch) {
  if (!Array.isArray(branch)) throw Error('无法读取 Goal 分支。');
  // Insertion order is newest first, including nulls that mask older entries.
  const latest = new Map();
  for (let i = branch.length - 1; i >= 0; i--) {
    const { type, customType, data } = branch[i];
    if (type !== 'custom' || typeof customType !== 'string' || !/^toolkit:goal(?::|$)/.test(customType))
      continue;
    if (![ENTRY, V2, V3].includes(customType)) throw Error('未知 Goal 记录类型，停止自动推进。');
    if (!latest.has(customType)) latest.set(customType, validate(data, customType));
  }
  const goals = [...latest.values()].filter(Boolean);
  const unfinished = goals.filter((g) => g.status !== 'complete');
  const conflict = unfinished.length > 1;
  return {
    v1: latest.get(ENTRY) ?? null,
    v2: latest.get(V2) ?? null,
    v3: latest.get(V3) ?? null,
    conflict,
    selected: conflict ? null : (unfinished[0] ?? goals[0] ?? null),
  };
}

export function limitsOf(g, now = Date.now()) {
  timestamp(now);
  if (
    ![g.used, g.requests, g.attempts, g.continuations].every(counter) ||
    ![g.budget, g.turns, g.rounds].every((n) => counter(n) && n > 0)
  )
    throw Error('Goal 用量或限额异常。');
  const limits = [];
  if (g.deadlineAt !== null && now >= timestamp(g.deadlineAt)) limits.push('deadline');
  if (budgetUsed(g) >= g.budget) limits.push('budget');
  if (g.requests >= g.turns || g.attempts >= g.turns) limits.push('turns');
  if (g.continuations >= g.rounds) limits.push('rounds');
  return limits;
}

export function reviseV3(g, cmd, now = Date.now()) {
  timestamp(now);
  if (!record(cmd)) throw Error('Goal 命令无效。');
  const { action, options = {}, objective, durationMs, id } = cmd;
  if (
    !record(options) ||
    Object.keys(options).some((key) => !Object.hasOwn(defaults, key)) ||
    (Object.keys(options).length && !['start', 'update', 'resume'].includes(action))
  )
    throw Error('Goal 限额选项无效。');
  if (
    Object.keys(cmd).some((key) => !['action', 'options', 'objective', 'durationMs', 'id'].includes(key)) ||
    (durationMs !== undefined && !['start', 'resume'].includes(action)) ||
    (objective !== undefined && !['start', 'update'].includes(action)) ||
    (id !== undefined && (action !== 'clear' || !identifier(id)))
  )
    throw Error('Goal 命令或选项无效。');

  if (action === 'start') {
    if (g != null) {
      const previous = validate(g, g.schema === 3 ? V3 : g.schema === 2 ? V2 : ENTRY);
      if (previous && previous.status !== 'complete') throw Error('已有未完成目标。');
    }
    return {
      ...create(objective, options),
      updatedAt: now,
      schema: 3,
      deadlineAt: durationMs === undefined ? null : timestamp(now + duration(durationMs)),
      attempts: 0,
      cancelled: 0,
      transportMeasured: false,
      limits: [],
      contentRevision: 1,
      result: '',
      observations: null,
      review: null,
      pendingActions: [],
      checks: [],
    };
  }
  if (!g || !validate(g, V3)) throw Error('当前分支没有 v3 目标。');
  if (action !== 'clear' && g.status === 'complete') throw Error('目标已完成。');

  function change(event, fields) {
    // A pause or edit during a clock rollback must not revive an expired
    // deadline. Only an explicit renewal starts a new time interval.
    const updatedAt = g.deadlineAt !== null && durationMs === undefined ? Math.max(now, g.updatedAt) : now;
    const next = { ...snapshot(g, event, fields), updatedAt };
    if (options.budget !== undefined && g.budgetBasis === 'growth') next.budgetBasis = 'total';
    if (event === 'resumed' && next.budgetBasis === 'growth') next.contextTokens = 0;
    next.limits = limitsOf(next, updatedAt);
    validate(next, V3);
    return next;
  }
  if (action === 'clear') {
    if (id !== undefined && id !== g.id) throw Error('目标 ID 不匹配。');
    return change('cleared', {
      status: 'cleared',
      review: null,
      ...(g.planReview === undefined ? {} : { planReview: null }),
    });
  }
  if (action === 'pause') return change('pause', { status: 'paused', reason: '用户暂停', review: null });
  if (action === 'update') {
    const next = change('updated', {
      ...options,
      objective: checkedText(objective, 4000),
      contentRevision: g.contentRevision + 1,
      ...(g.items === undefined ? {} : { items: [] }),
      ...(g.needsIntegration === undefined ? {} : { needsIntegration: false }),
      status: 'paused',
      progress: '',
      checkpoint: '',
      reason: '',
      stalls: 0,
      observations: null,
      review: null,
      ...(g.planReview === undefined ? {} : { planReview: null }),
      result: '',
      evidence: '',
    });
    delete next.workflow;
    return next;
  }
  if (action !== 'resume' || g.status === 'active') throw Error('仅可恢复暂停、阻塞或预算受限的目标。');
  if (g.pendingActions.length) throw Error('请先核查待确认动作，再恢复目标。');
  if (durationMs === undefined && g.deadlineAt !== null && now < g.updatedAt)
    throw Error('时钟回退，请核对后重新指定 --deadline。');
  const next = change('resumed', {
    ...options,
    receipts: [],
    deadlineAt: durationMs === undefined ? g.deadlineAt : timestamp(now + duration(durationMs)),
    status: 'active',
    reason: '',
    stalls: 0,
    checkpoint: g.progress,
    review: null,
    observations: g.observations?.pending ? { ...g.observations, pending: false } : g.observations,
  });
  if (next.limits.length)
    throw Error(
      '已触及限额，请用 /goal resume 重新指定 ' + next.limits.map((key) => '--' + key).join('、') + '。',
    );
  return next;
}
