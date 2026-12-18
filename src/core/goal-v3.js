import { createHash, randomUUID } from 'node:crypto';
import { registerGoal, summary as legacySummary } from './goal.js';
import { checkedText, snapshot, startBudget, ENTRY, revise } from './goal-state.js';
import { V3, limitsOf, parse, readBranch, reviseV3 } from './goal-v3-state.js';
import { prompt, stopText, summary, workflowGoal } from './goal-v3-policy.js';
import { validateChecks, assess } from './goal-v3-evidence.js';
import { createGoalHost } from './goal-v3-host.js';
import { installGoalLifecycle } from './goal-v3-lifecycle.js';

const time = { now: Date.now, monotonic: () => performance.now(), setTimeout, clearTimeout };
const names = ['get_goal', 'update_goal', 'complete_goal'];
const branch = (ctx) => ctx.sessionManager.getBranch();
const read = (ctx) => readBranch(branch(ctx));
const child = (ctx) =>
  ctx.sessionManager.getEntries().some((e) => e.type === 'custom' && e.customType === 'pi-web:subagent');
const notify = (ctx, msg, type = 'info') => {
  try {
    ctx.ui?.notify?.(msg, type);
  } catch {
    /* closed session */
  }
};
const details = (g) => ({
  content: [{ type: 'text', text: g?.schema === 3 ? summary(g) : legacySummary(g) }],
  details: { goal: g },
});
const unfinished = (g) => g && g.status !== 'complete';
const conflictText = (s) =>
  '目标冲突，已阻止执行。请核对以下目标。\n' +
  [s.v1, s.v2, s.v3]
    .filter(unfinished)
    .map((g) => `v${g.schema ?? 1} ${g.id} ${g.status} ${g.objective}`)
    .join('\n');
const explicit = (text) =>
  /^(?:请|帮我|请帮我|麻烦)?(?:创建|启动|开启|设置|新建|建立|使用|开一个|create|start|set)\s*(?:一个|新的|持久|a |an |a new )*\s*goal\b/i.test(
    text,
  ) && !/[?？]$|不要|禁止|仅讨论|do not/i.test(text);
const help = [
  '/goal [--rounds 8] [--turns 60] [--budget 总量] [--deadline 2h] 目标',
  '/goal status · history · pause · update 新目标 · resume · clear',
  '可选 --manual 等待人工确认，--require-tool 工具名 仅核查成功调用。/goal reconcile <目标ID> 核对未决动作。',
  '默认按新增工作量估算 250000 Token，重发上下文仍可能计费。显式 --budget 按累计总量。',
  '时限需要宿主支持。暂停撤销后续推进，立即中断请使用 Stop。',
].join('\n');

// One command and one set of tool names. Existing v1 sessions retain the old protocol.
export function registerGoalV3(pi, options = {}) {
  const clock = options.clock ?? time;
  const now = () => clock.now();
  const local = options.host ?? createGoalHost();
  const resolve = (ctx) => options.resolveHost?.(ctx) ?? local;
  const enabled = (ctx) => options.enabled === true || resolve(ctx).enabled === true;
  let live,
    collision = false,
    intent,
    confirmation;
  const offered = new Set();
  function discardIntent() {
    const pending = intent;
    intent = undefined;
    pending?.cancel?.();
  }
  function releaseOffered() {
    if (!offered.size) return;
    const keep = pi.getActiveTools().filter((t) => !offered.has(t));
    offered.clear();
    pi.setActiveTools(keep);
  }
  const save = (g) => pi.appendEntry(V3, g);
  const state = (g, event, fields) => {
    const next = { ...snapshot(g, event, fields), updatedAt: now() };
    next.limits = limitsOf(next, next.updatedAt);
    return next;
  };
  function owns(r, ctx) {
    if (!r || live !== r || r.detached || r.storageError || r.session !== ctx.sessionManager.getSessionId())
      return false;
    const entries = branch(ctx);
    const s = readBranch(entries);
    return (
      !s.conflict &&
      s.v3?.id === r.goal.id &&
      s.v3.revision === r.goal.revision &&
      (!r.anchor || entries.some((e) => e.id === r.anchor))
    );
  }
  function dispose(r) {
    if (!r || live !== r) return;
    live = undefined;
    r.revoked = true;
    clock.clearTimeout(r.timer);
    for (const release of r.release) release?.();
    pi.setActiveTools(pi.getActiveTools().filter((name) => !r.added.includes(name)));
  }
  function abort(r) {
    try {
      r.host.stop ? r.host.stop(r.ctx) : r.ctx.abort();
    } catch {
      r.ctx.abort();
      notify(r.ctx, '无法确认队列交还，请核对。', 'warning');
    }
  }
  function apiError(r, error) {
    if (!r || r !== live) return;
    r.storageError = true;
    r.revoked = true;
    clock.clearTimeout(r.timer);
    abort(r);
    notify(r.ctx, 'Goal 已停止，请核对记录及在途动作。' + error.message, 'warning');
  }
  function record(r, event, fields) {
    if (!owns(r, r.ctx)) throw Error('目标或分支已改变。');
    const next = state(r.goal, event, fields);
    try {
      save(next);
    } catch (error) {
      apiError(r, error);
      throw error;
    }
    r.goal = next;
  }
  function halt(r, status, reason, interrupt = true) {
    if (!r || live !== r || r.revoked) return;
    r.revoked = true;
    clock.clearTimeout(r.timer);
    try {
      if (owns(r, r.ctx) && r.goal.status === 'active') record(r, status, { status, reason, review: null });
    } finally {
      if (interrupt) abort(r);
    }
  }
  function open(r, ctx) {
    if (!r || live !== r || r.revoked || r.goal.status !== 'active') return false;
    if (!owns(r, ctx)) {
      halt(r, 'paused', '会话或分支已切换。');
      return false;
    }
    if (ctx.signal?.aborted) return false;
    if (r.goal.deadlineAt !== null) {
      if (!r.host.canTime || now() < r.started) {
        halt(r, 'paused', '宿主能力变化或时钟回退。');
        return false;
      }
      if (now() >= r.goal.deadlineAt || clock.monotonic() >= r.until) {
        halt(r, 'budget_limited', '已到截止时间。');
        return false;
      }
    }
    return true;
  }
  function begin(ctx, g, natural = false, reserved) {
    if (!enabled(ctx)) throw Error('当前宿主不能执行新版目标。');
    const host = resolve(ctx);
    if (live || host.stopping || (!natural && !ctx.isIdle()) || ctx.hasPendingMessages())
      throw Error('请等待当前操作结束。');
    if (g.deadlineAt !== null && (!host.canTime || !host.measured || typeof host.bindAttempts !== 'function'))
      throw Error('当前宿主不支持逐次发送控制和草稿交还，不能启用 --deadline。');
    const selected = pi.getActiveTools();
    if (!selected.some((n) => ['update_goal', 'codemode', 'tool_search'].includes(n)))
      throw Error('请先启用 update_goal、codemode 或 tool_search。');
    const registered = pi.getAllTools();
    if (
      !registered.some((t) => t.name === 'complete_goal' && t.exposure === 'model-only') ||
      !registered.some((t) => t.name === 'update_goal' && t.exposure !== 'hidden')
    )
      throw Error('缺少完成或进度工具。');
    const start = now();
    if (g.deadlineAt !== null && start >= g.deadlineAt) throw Error('已到截止时间。');
    const added = names.filter((n) => !selected.includes(n));
    const r = {
      ctx,
      host,
      goal: g,
      session: ctx.sessionManager.getSessionId(),
      release: [],
      added,
      started: start,
      until: g.deadlineAt === null ? Infinity : clock.monotonic() + g.deadlineAt - start,
      terminated: new Set(),
    };
    confirmation = undefined;
    save(g);
    live = r;
    try {
      r.anchor = branch(ctx).at(-1)?.id;
      r.release.push(host.enter?.());
      if (host.measured || reserved) {
        const bind = reserved ?? ((permit) => host.bindAttempts(permit));
        r.release.push(
          bind(() => {
            try {
              if (!open(r, ctx) || r.final || r.candidate || host.activeInput?.()) return false;
              if (r.goal.attempts >= r.goal.turns || r.goal.requests >= r.goal.turns) {
                halt(r, 'budget_limited', '传输次数耗尽。');
                return false;
              }
              record(r, 'attempt', { attempts: r.goal.attempts + 1, transportMeasured: true });
              return true;
            } catch (error) {
              apiError(r, error);
              return false;
            }
          }),
        );
      }
      r.release.push(
        host.subscribeStop?.(() => {
          confirmation = undefined;
          halt(r, 'paused', '用户已中止。', false);
        }),
      );
      if (g.deadlineAt !== null) {
        r.timer = clock.setTimeout(() => {
          try {
            halt(r, 'budget_limited', '已到截止时间。');
          } catch (error) {
            apiError(r, error);
          }
        }, g.deadlineAt - start);
        r.timer?.unref?.();
      }
      pi.setActiveTools([...selected, ...added]);
      if (!pi.getActiveTools().includes('complete_goal')) throw Error('完成入口被禁用。');
      notify(ctx, summary(g));
      if (!natural)
        pi.sendMessage(
          { customType: 'goal-v3-start', content: summary(g), display: true, details: { id: g.id } },
          { triggerTurn: true },
        );
    } catch (error) {
      try {
        halt(r, 'blocked', '启动失败，请检查宿主和工具。', false);
      } finally {
        dispose(r);
      }
      throw error;
    }
  }
  function newGoal(ctx, cmd) {
    const { checks: requested = [], ...base } = cmd;
    const g = startBudget(reviseV3(null, base, now()), cmd.options);
    const checks = validateChecks([...(options.checks?.(structuredClone(g)) ?? []), ...requested]);
    for (const check of requested) {
      if (check.kind === 'manual' && !resolve(ctx).principal?.(ctx))
        throw Error('当前入口没有可靠的人工确认接口。');
      if (check.kind === 'tool') {
        const name = check.id.slice(8);
        if (
          [...names, 'create_goal', 'codemode', 'tool_search'].includes(name) ||
          !pi.getActiveTools().includes(name)
        )
          throw Error('验收工具必须是已启用的具体业务工具。');
      }
    }
    return { ...g, checks };
  }
  function verify(g, candidate) {
    const report = options.verify?.({ goal: structuredClone(g), ...candidate });
    if (report?.then) throw Error('核验器必须同步返回已取得的回执。');
    const receiptIds = g.checks
      .filter((c) => c.kind === 'tool' && c.id.startsWith('receipt:'))
      .map((c) => c.id);
    const manualOnly = g.checks.every((c) => c.kind === 'manual' || receiptIds.includes(c.id));
    const version =
      report?.version ??
      (manualOnly
        ? createHash('sha256')
            .update(JSON.stringify([g.id, g.contentRevision, candidate, g.receipts]))
            .digest('hex')
        : undefined);
    const passed = [
      ...(report?.passed ?? []).filter((id) => !id.startsWith('receipt:')),
      ...receiptIds.filter((id) => g.receipts?.includes(id)),
    ];
    return { verdict: assess(g, candidate, { ...report, passed, version }), version };
  }
  function issue(ctx, g) {
    const host = resolve(ctx);
    if (
      !g.review ||
      g.status !== 'blocked' ||
      host.activeInput?.() ||
      g.pendingActions.length ||
      (g.deadlineAt !== null && now() >= g.deadlineAt)
    )
      return '';
    const user = host.principal?.(ctx);
    if (!user) return '';
    const { verdict, version } = verify(g, g.review.candidate);
    if (!verdict.manual || !version || version !== g.review.version) return '';
    confirmation = {
      code: randomUUID(),
      user,
      id: g.id,
      revision: g.revision,
      session: ctx.sessionManager.getSessionId(),
      epoch: host.stopEpoch?.(),
    };
    return (
      '\n待人工验收 ' +
      g.checks
        .filter((c) => c.kind === 'manual')
        .map((c) => c.label)
        .join('、') +
      '\n' +
      g.review.candidate.result +
      '\n/goal confirm ' +
      confirmation.code
    );
  }
  async function confirm(ctx, g, code) {
    const key = confirmation,
      host = resolve(ctx);
    if (
      !key ||
      key.code !== code ||
      key.user !== host.principal?.(ctx) ||
      key.session !== ctx.sessionManager.getSessionId() ||
      key.revision !== g?.revision ||
      key.id !== g.id ||
      key.epoch !== host.stopEpoch?.() ||
      g.status !== 'blocked' ||
      !g.review ||
      g.pendingActions.length ||
      host.hasChildren?.() ||
      host.activeInput?.() ||
      host.stopping
    )
      throw Error('确认已失效，请重新核对 /goal status。');
    confirmation = undefined;
    if (
      host.requireDialog &&
      (await ctx.ui.confirm(
        '确认当前交付已通过人工验收？',
        g.objective + '\n' + g.review.candidate.result,
      )) !== true
    )
      throw Error('尚未确认。');
    const selected = read(ctx).selected;
    if (
      selected?.id !== g.id ||
      selected.revision !== g.revision ||
      live ||
      key.epoch !== host.stopEpoch?.() ||
      key.session !== ctx.sessionManager.getSessionId() ||
      key.user !== host.principal?.(ctx) ||
      ctx.hasPendingMessages() ||
      host.activeInput?.() ||
      host.hasChildren?.()
    )
      throw Error('确认期间会话已改变。');
    const { verdict, version } = verify(g, g.review.candidate);
    if (
      !verdict.manual ||
      !version ||
      version !== g.review.version ||
      (g.deadlineAt !== null && now() >= g.deadlineAt)
    )
      throw Error('验收条件或时限已改变。');
    const next = state(g, 'complete', {
      ...g.review.candidate,
      status: 'complete',
      source: 'manual',
      review: null,
      reason: '',
    });
    save(next);
    pi.sendMessage(
      {
        customType: 'goal-v3-summary',
        display: true,
        content: summary(next),
        details: { goalId: g.id, revision: next.revision },
      },
      { triggerTurn: false },
    );
    notify(ctx, 'Goal · complete');
  }
  function finish(r) {
    try {
      const { verdict, version } = verify(r.goal, r.candidate);
      if (verdict.ok)
        return { status: 'complete', ...r.candidate, source: verdict.source, reason: '', review: null };
      return {
        status: 'blocked',
        reason: verdict.reason + (verdict.manual ? ' 核对 /goal status。' : ''),
        review: verdict.manual && version ? { candidate: r.candidate, version } : null,
      };
    } catch {
      return { status: 'blocked', reason: '验收器异常，请核对证据。' };
    }
  }
  function restore(_, ctx) {
    discardIntent();
    confirmation = undefined;
    releaseOffered();
    const r = live;
    if (r) {
      r.detached = true;
      r.revoked = true;
      clock.clearTimeout(r.timer);
      if (ctx.isIdle()) dispose(r);
      else abort(r);
    }
    collision =
      pi.getCommands().filter((c) => c.name === 'goal').length > 1 ||
      [...names, 'create_goal'].some((n) => pi.getAllTools().filter((t) => t.name === n).length > 1);
    if (child(ctx) || collision) return;
    const s = read(ctx);
    if (s.conflict) return notify(ctx, conflictText(s), 'warning');
    if (s.v3?.status === 'active') {
      const next = state(s.v3, 'paused', {
        status: 'paused',
        reason: '会话已恢复或切换，核对后用 /goal resume。',
        review: null,
      });
      save(next);
      notify(ctx, summary(next));
    }
  }
  async function command(args, ctx, legacy) {
    if (intent?.workflow) discardIntent();
    try {
      if (child(ctx) || collision) throw Error('仅允许无冲突的父会话管理目标。');
      const cmd = parse(args);
      if (cmd.action === 'help') return notify(ctx, help);
      const s = read(ctx);
      if (cmd.action === 'history') {
        const rows = branch(ctx).filter(
          (e) =>
            e.type === 'custom' &&
            [ENTRY, V3, 'toolkit:goal:v2'].includes(e.customType) &&
            !['usage', 'attempt', 'receipt', 'pending'].includes(e.data.event),
        );
        return notify(
          ctx,
          rows
            .slice(-12)
            .map(
              ({ data: g }) =>
                `v${g.schema ?? 1} ${g.status} ${g.event} ${(g.reason || g.progress || g.objective || '').slice(0, 140)}`,
            )
            .join('\n') || '暂无记录。',
        );
      }
      if (s.conflict && !cmd.id) throw Error(conflictText(s));
      let g = s.selected;
      if (cmd.id) {
        const found = [s.v1, s.v2, s.v3].filter((x) => x?.id === cmd.id);
        if (found.length !== 1) throw Error('无法唯一识别目标。');
        g = found[0];
      }
      if (cmd.action === 'status')
        return notify(ctx, g?.schema === 3 ? summary(g) + issue(ctx, g) : g ? legacySummary(g) : help);
      if (cmd.action === 'pause' && live) {
        if (!owns(live, ctx)) throw Error('目标已改变。');
        halt(live, 'paused', '用户暂停。', false);
        notify(ctx, summary(live.goal));
        return;
      }
      if (live || !ctx.isIdle() || ctx.hasPendingMessages() || resolve(ctx).stopping)
        throw Error('请先等待本轮结束。');
      if (cmd.action === 'confirm') return await confirm(ctx, g, cmd.code);
      if (cmd.action === 'reconcile') {
        if (g?.schema !== 3 || !g.pendingActions.length || g.status === 'complete')
          throw Error('没有待核查动作。');
        const identity = ctx.sessionManager.getSessionId(),
          leaf = ctx.sessionManager.getLeafId();
        const host = resolve(ctx),
          epoch = host.stopEpoch?.();
        const label = g.pendingActions.map((a) => a.name + ' ' + a.id).join('\n');
        if (
          !ctx.hasUI ||
          typeof ctx.ui?.confirm !== 'function' ||
          host.hasChildren?.() ||
          (await ctx.ui.confirm('已在外部核实以下动作的结果？此操作仅解除待核查状态，不会重试。', label)) !==
            true
        )
          throw Error('保留未决动作，未自动恢复。');
        const nowLive = read(ctx).v3;
        if (
          live ||
          ctx.sessionManager.getSessionId() !== identity ||
          ctx.sessionManager.getLeafId() !== leaf ||
          nowLive?.id !== g.id ||
          nowLive.revision !== g.revision ||
          epoch !== host.stopEpoch?.() ||
          host.activeInput?.() ||
          host.hasChildren?.() ||
          ctx.hasPendingMessages()
        )
          throw Error('核查期间状态已改变。');
        const next = state(g, 'reconciled', {
          status: 'paused',
          pendingActions: [],
          review: null,
          receipts: [],
          reason: '用户已核对未决操作。请按需更新目标或手动恢复。',
        });
        save(next);
        return notify(ctx, summary(next));
      }
      confirmation = undefined;
      if (cmd.action === 'start') {
        if (unfinished(g)) throw Error('尚有未完成目标，请先 /goal status。');
        if (!enabled(ctx) && cmd.durationMs === undefined && !cmd.checks) return legacy(args, ctx);
        return begin(ctx, newGoal(ctx, cmd));
      }
      if (g?.schema === 2) throw Error('实验 v2 目标只读。');
      if (!g) throw Error('当前分支没有目标。');
      if (g.schema !== 3) {
        if (cmd.durationMs !== undefined) throw Error('旧目标不支持 --deadline。');
        if (cmd.id) {
          pi.appendEntry(ENTRY, revise(g, cmd));
          return notify(ctx, '已清除该旧目标。');
        }
        return legacy(args, ctx);
      }
      if (g.pendingActions.length && ['resume', 'clear'].includes(cmd.action)) {
        if (options.reconciled?.(structuredClone(g)) !== true)
          throw Error('请先核实未决动作，再运行 /goal reconcile ' + g.id);
        g = { ...g, pendingActions: [] };
      }
      const next = reviseV3(g, cmd, now());
      if (cmd.action === 'update' || cmd.action === 'resume') next.receipts = [];
      if (next.status === 'active') return begin(ctx, next);
      save(next);
      notify(ctx, summary(next));
    } catch (error) {
      notify(ctx, error.message, 'warning');
    }
  }

  // Delegate only the existing v1 branch. The normal route never registers duplicate hooks or tools.
  const legacy = Object.create(pi);
  legacy.registerCommand = (name, def) =>
    pi.registerCommand(name, { ...def, handler: (args, ctx) => command(args, ctx, def.handler) });
  legacy.registerTool = (def) =>
    pi.registerTool({
      ...def,
      execute: async (id, input, signal, update, ctx) => {
        const s = read(ctx);
        if (collision || child(ctx) || signal?.aborted || s.conflict) throw Error('目标不可用。');
        if (def.name === 'get_goal') return details(s.selected);
        if (def.name === 'create_goal' && enabled(ctx)) {
          if (!intent?.allowed || intent.id !== id || unfinished(s.selected) || live)
            throw Error('当前请求未授权这次创建，或已有未完成目标。请先用 get_goal 核对。');
          const options = { budget: input.token_budget };
          const next = newGoal(ctx, { action: 'start', objective: input.objective, options });
          intent = undefined;
          begin(ctx, next, true);
          return details(next);
        }
        if (
          !live &&
          (!s.selected?.schema ||
            s.selected.schema === 1 ||
            (!enabled(ctx) && s.selected.status === 'complete'))
        )
          return def.execute(id, input, signal, update, ctx);
        if (def.name !== 'update_goal' || !open(live, ctx) || live.final || live.candidate)
          throw Error('无有效的运行目标。');
        if (input.status === 'active') {
          const progress = checkedText(input.progress);
          if (progress !== live.goal.progress) record(live, 'progress', { progress });
          return details(live.goal);
        }
        if (!['blocked', 'paused'].includes(input.status)) throw Error('请单独直调 complete_goal。');
        live.final = { status: input.status, reason: checkedText(input.reason) };
        return { ...details({ ...live.goal, ...live.final }), terminate: true };
      },
    });
  legacy.on = (name, handler) =>
    pi.on(name, (e, ctx) => {
      if (name === 'session_shutdown') return handler(e, ctx);
      if (live) return;
      const s = read(ctx);
      if (s.conflict || (s.v2 && unfinished(s.v2)) || (s.v3 && unfinished(s.v3))) return;
      if (enabled(ctx) && name === 'input') return;
      return handler(e, ctx);
    });
  registerGoal(legacy);
  pi.on('session_start', restore);
  pi.on('session_tree', restore);
  pi.on('session_shutdown', (_, ctx) => {
    const r = live;
    discardIntent();
    confirmation = undefined;
    if (r) {
      r.revoked = true;
      r.detached = true;
    }
    resolve(ctx).close?.();
    if (r) {
      if (!ctx.isIdle()) abort(r);
      dispose(r);
    }
  });
  pi.on('input', (e, ctx) => {
    discardIntent();
    if (e.source === 'extension' || child(ctx) || collision) return;
    if (stopText(e.text)) {
      confirmation = undefined;
      if (live) {
        halt(live, 'paused', '用户已停止。');
        return { action: 'handled' };
      }
      return;
    }
    if (live || !enabled(ctx) || e.streamingBehavior || !['interactive', 'rpc'].includes(e.source)) return;
    const direct = explicit(e.text.trim().split('\n')[0]);
    const workflow =
      !direct &&
      workflowGoal(
        e.text,
        new Set(
          pi
            .getCommands()
            .filter((c) => c.source === 'skill')
            .map((c) => c.name.slice('skill:'.length)),
        ),
      );
    if (!direct && !workflow) return;
    const s = read(ctx);
    if (s.conflict || unfinished(s.selected)) {
      notify(
        ctx,
        s.conflict ? conflictText(s) : '已有未完成目标，未替换或恢复。请核对 /goal status。',
        'warning',
      );
      return;
    }
    const host = resolve(ctx);
    const pending = {
      allowed: direct,
      workflow,
      text: e.text,
      session: ctx.sessionManager.getSessionId(),
      epoch: host.stopEpoch?.(),
    };
    // Pi Web can bind the transport only while idle. Do not authorize a send
    // or write a goal before the SDK has accepted this specific user prompt.
    if (workflow && host.measured) {
      let permit;
      const release = host.bindAttempts(() => permit?.() === true);
      pending.cancel = release;
      pending.bind = (check) => {
        permit = check;
        pending.cancel = undefined;
        return release;
      };
    }
    intent = pending;
  });
  pi.on('before_agent_start', (e, ctx) => {
    // Use the original message once, after preflight and before the first model request.
    if (intent) {
      const request = intent;
      if (
        e.messageType !== 'user' ||
        e.prompt !== request.text ||
        live ||
        child(ctx) ||
        collision ||
        request.session !== ctx.sessionManager.getSessionId() ||
        request.epoch !== resolve(ctx).stopEpoch?.()
      ) {
        discardIntent();
        return;
      }
      if (request.workflow) {
        try {
          const s = read(ctx);
          if (s.conflict || unfinished(s.selected)) throw Error('请先核对 /goal status。');
          const goal = newGoal(ctx, { action: 'start', objective: request.text, options: {} });
          begin(ctx, { ...goal, workflow: request.workflow }, true, request.bind);
        } catch (error) {
          notify(ctx, '未能启动工作流 Goal。' + error.message, 'warning');
          return;
        } finally {
          discardIntent();
        }
      }
    }
    if (open(live, ctx)) e.systemPromptOptions.sections.toolkit_goal = prompt(live.goal);
    else if (intent?.allowed) {
      const selected = e.systemPromptOptions.selectedTools;
      if (!selected.some((n) => ['codemode', 'tool_search', 'create_goal'].includes(n))) {
        intent = undefined;
        return;
      }
      for (const name of ['create_goal', ...names])
        if (!selected.includes(name)) {
          offered.add(name);
          selected.push(name);
        }
      e.systemPromptOptions.sections.toolkit_goal =
        'The user requested a goal. Directly call create_goal alone first. Finish by calling complete_goal alone with result and evidence. Never finish via Codemode.';
    }
  });
  pi.on('message_end', ({ message }) => {
    if (!intent || message.role !== 'assistant') return;
    const calls = message.content.filter((p) => p.type === 'toolCall');
    intent.id = calls.length === 1 && calls[0].name === 'create_goal' ? calls[0].id : null;
  });
  pi.on('tool_call', (e) => {
    if (
      intent &&
      (!intent.id || e.toolName !== 'create_goal' || e.toolCallId !== intent.id || e.parentToolCallId)
    )
      return { block: true, terminate: true, reason: '必须单独直接创建目标。' };
  });
  pi.on('agent_settled', () => {
    discardIntent();
    releaseOffered();
  });
  pi.registerTool({
    name: 'complete_goal',
    label: '提交 Goal 验收',
    exposure: 'model-only',
    defaultActive: false,
    description: 'Submit the final user-facing result and verifiable evidence as the only tool call.',
    parameters: {
      type: 'object',
      properties: {
        result: { type: 'string', minLength: 1, maxLength: 4000 },
        evidence: { type: 'string', minLength: 1, maxLength: 1200 },
      },
      required: ['result', 'evidence'],
      additionalProperties: false,
    },
    async execute(id, input, signal, _update, ctx) {
      const r = live;
      if (!open(r, ctx) || signal?.aborted || r.permitted !== id || r.final || r.candidate)
        throw Error('无有效的验收申请。');
      r.candidate = { result: checkedText(input.result, 4000), evidence: checkedText(input.evidence) };
      return { content: [{ type: 'text', text: '已收到交付，等待核验。' }], details: {}, terminate: true };
    },
  });
  installGoalLifecycle(pi, {
    getRun: () => live,
    open,
    owns,
    halt,
    record,
    dispose,
    now,
    apiError,
    finish,
    admit(r, action, ctx) {
      record(r, 'pending', { pendingActions: [...r.goal.pendingActions, action] });
      return open(r, ctx);
    },
    inspect: (r, e) => options.inspect?.({ goal: structuredClone(r.goal), event: e }),
  });
}
