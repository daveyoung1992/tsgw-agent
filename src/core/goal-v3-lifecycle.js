import { asksUser, businessLimit, meter, prompt, summary } from './goal-v3-policy.js';
import { limitsOf } from './goal-v3-state.js';
import { progress, observe } from './goal-v3-evidence.js';

const stop = (status, reason) => ({ status, reason });
const blocked = (reason) => stop('blocked', reason);
const deny = (reason) => ({ block: true, terminate: true, reason });
const control = new Set(['get_goal', 'create_goal', 'update_goal', 'complete_goal']);
const readOnly = new Set(['read', 'grep', 'ls', 'find', 'get_subagent_result']);
const refused = /denied|forbidden|not approved|拒绝|未授权|requires explicit interactive confirmation/i;
// Recognise a failing assertion, never a bare exit code, timeout or arbitrary shell script.
// This allows a repair loop. Only a trusted domain adapter can award progress for it.
const singleTest = /^(?:node --test|npm test|python3 -m pytest|pytest)(?: [\w./=@:-]+)*$/;
export function testFailure(command, output) {
  if (!singleTest.test(command) || !/Command exited with code 1\s*$/.test(output)) return false;
  if (
    /timed? ?out|signal|cancelled [1-9]|uncaughtException|internal error|not found|permission denied/i.test(
      output,
    )
  )
    return false;
  if (command.startsWith('node ') || command.startsWith('npm ')) {
    return (
      /(?:ERR_ASSERTION|AssertionError)/.test(output) && /(?:^|\n)(?:#|ℹ) fail [1-9]\d*(?:\s|$)/u.test(output)
    );
  }
  return (
    /(?:AssertionError|E +assert )/.test(output) &&
    /[1-9]\d* failed/.test(output) &&
    !/\d+ errors?/.test(output)
  );
}
const summaryEntry = (g) => ({
  type: 'custom_message',
  customType: 'goal-v3-summary',
  display: true,
  details: { goalId: g.id, revision: g.revision },
  content: summary(g),
});

// Work admitted by the SDK can outlive a stop. Only an adapter or a terminal receipt
// clears an uncertain action. Never infer successful execution from a tool name.
export function installGoalLifecycle(pi, api) {
  const { getRun, open, owns, halt, record, dispose, now, inspect, admit, finish, apiError } = api;
  function listen(name, fn) {
    pi.on(name, (event, ctx) => {
      const run = getRun();
      if (!run) return;
      try {
        return fn(event, ctx, run);
      } catch (error) {
        apiError(run, error);
        if (name === 'tool_call') return deny('无法核对目标状态。');
      }
    });
  }
  listen('before_provider_request', (_, ctx, r) => {
    if (!open(r, ctx) || r.final || r.candidate || businessLimit(r.goal) || r.host.activeInput?.()) {
      if (!r.revoked) halt(r, 'paused', '存在待处理输入或已停止的执行。');
      else ctx.abort();
      return;
    }
    r.raw = undefined;
  });
  listen('provider_stream_event', ({ data }, _, r) => {
    if (data?.type === 'response.completed') r.raw = data.response?.usage ?? null;
  });
  listen('message_end', ({ message }, ctx, r) => {
    if (message.role !== 'assistant') return;
    r.permitted = undefined;
    r.terminated.clear();
    if (!open(r, ctx) || r.final || ['aborted', 'error'].includes(message.stopReason)) return;
    const calls = message.content.filter((p) => p.type === 'toolCall');
    const complete = calls.find((c) => c.name === 'complete_goal');
    const invalid = calls.some(
      (c) => c.name === 'create_goal' || (c.name === 'update_goal' && c.arguments?.status === 'complete'),
    );
    const counts = meter(r.goal, message, r.raw, now());
    if (invalid || (complete && calls.length !== 1)) r.final = blocked('完成必须单独直调 complete_goal。');
    else if (message.stopReason === 'length') r.final = blocked('响应截断，请核对。');
    else if (counts.unknown > r.goal.unknown) r.final = stop('paused', '用量缺报或矛盾，请核对累计值。');
    else if (complete) {
      const { result, evidence } = complete.arguments ?? {};
      if (
        typeof result !== 'string' ||
        !result.trim() ||
        result.length > 4000 ||
        typeof evidence !== 'string' ||
        !evidence.trim() ||
        evidence.length > 1200
      )
        r.final = blocked('请提供有效的交付内容与依据。');
      else r.permitted = complete.id;
    } else if (businessLimit(counts)) r.final = stop('budget_limited', '本轮额度已用尽。');
  });
  listen('tool_call', (e, ctx, r) => {
    if (!open(r, ctx) || r.final || r.candidate) return deny('目标已停止或正在结算。');
    if (r.host.activeInput?.() || ctx.hasPendingMessages()) {
      r.final = stop('paused', '有待处理的用户输入。');
      return deny(r.final.reason);
    }
    if (
      e.toolName === 'create_goal' ||
      (e.toolName === 'update_goal' && e.input?.status === 'complete') ||
      (e.toolName === 'complete_goal' && (e.parentToolCallId || e.toolCallId !== r.permitted))
    ) {
      r.final = blocked('拒绝旧入口或嵌套完成。');
      return deny(r.final.reason);
    }
    if (control.has(e.toolName)) return;
    if (e.toolName === 'Agent' && !r.host.hasChildren) {
      r.final = blocked('未接入子代理回收检查，请先核对宿主能力。');
      return deny(r.final.reason);
    }
    if (!readOnly.has(e.toolName)) {
      if (r.goal.pendingActions.length >= 128) throw Error('未决动作过多。');
      const action = { name: e.toolName, id: e.toolCallId };
      if (e.toolName === 'bash' && typeof e.input?.command === 'string' && singleTest.test(e.input.command)) {
        r.testCommands ??= new Map();
        r.testCommands.set(e.toolCallId, e.input.command);
      }
      if (!admit(r, action, ctx)) return deny('未能确认操作记录，已停止。');
    }
  });
  listen('tool_execution_end', (e, ctx, r) => {
    if (!e.parentToolCallId && e.result?.terminate === true) r.terminated.add(e.toolCallId);
    if (r.detached || r.storageError || !owns(r, ctx)) return;
    const isControl = control.has(e.toolName);
    const action = r.goal.pendingActions.find((a) => a.id === e.toolCallId);
    const error = !!e.isError || e.result?.isError === true;
    const facts = !r.revoked && !isControl ? inspect(r, e) : null;
    const denied = error && refused.test(JSON.stringify(e.result?.content ?? ''));
    const command = r.testCommands?.get(e.toolCallId);
    r.testCommands?.delete(e.toolCallId);
    const output =
      e.result?.content
        ?.filter?.((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n') ?? '';
    const expected =
      error &&
      !denied &&
      !r.revoked &&
      (facts?.expectedFailure === true || (command && testFailure(command, output)));
    // Cancellation is not evidence that a previously admitted write did not occur.
    const unresolved = action && (facts?.uncertain || (error && !expected && !denied));
    if (action && !unresolved) {
      record(r, 'receipt', { pendingActions: r.goal.pendingActions.filter((a) => a.id !== e.toolCallId) });
    }
    if (r.revoked) return;
    const receipt = 'receipt:' + e.toolName;
    if (
      !error &&
      !e.parentToolCallId &&
      !facts?.uncertain &&
      r.goal.checks.some((c) => c.id === receipt) &&
      !r.goal.receipts?.includes(receipt)
    ) {
      record(r, 'tool_verified', { receipts: [...(r.goal.receipts ?? []), receipt] });
    }
    if (unresolved || facts?.uncertain) r.final = blocked('动作结果未知，核对后再恢复。');
    else if (error && !expected && !r.final)
      r.final = blocked(denied ? '操作未获授权。' : '工具调用异常，请先核对结果。');
    if (facts?.observations !== undefined) {
      record(r, 'observation', observe(r.goal, facts.observations));
      if (r.goal.observations.issue) r.final = blocked(r.goal.observations.issue.reason);
    }
  });
  listen('turn_end', (event, ctx, r) => {
    if (r.detached || r.storageError || event.message.role !== 'assistant' || !owns(r, ctx)) return;
    const msg = event.message;
    const counts = meter(r.goal, msg, r.raw, now());
    r.raw = undefined;
    record(r, 'usage', counts);
    if (r.revoked || msg.stopReason === 'aborted' || !open(r, ctx)) return;
    if (msg.stopReason === 'error') {
      halt(r, businessLimit(counts) ? 'budget_limited' : 'blocked', '模型请求失败，请核对。');
      return;
    }
    if (r.permitted && (!r.candidate || event.toolResults.length !== 1 || event.toolResults[0].isError)) {
      r.final = blocked('提交未通过工具校验。');
      r.candidate = undefined;
    }
    if (!r.final && !r.candidate && asksUser(msg)) r.final = blocked('等待用户决定。');
    if (r.final || r.candidate) {
      if (event.toolResults.some((t) => !r.terminated.has(t.toolCallId)) || ctx.hasPendingMessages()) {
        const f = r.final ?? blocked('有待处理输入或未结算操作。');
        halt(r, f.status, f.reason);
      }
    }
  });
  listen('agent_before_settle', (event, ctx, r) => {
    if (!open(r, ctx) || event.outcome !== 'completed') return;
    const g = r.goal;
    let final = r.final;
    if (
      ctx.hasPendingMessages() ||
      event.context.pendingMessages.length ||
      event.continue ||
      r.host.activeInput?.()
    )
      final = stop('paused', '用户输入或其他会话动作优先。');
    else if (g.pendingActions.length || r.host.hasChildren?.())
      final = blocked('还有待核对的工具或子代理结果。');
    else if (!final && r.candidate) final = finish(r, ctx);
    const next = progress(g);
    if (!final && limitsOf(g, now()).length) final = stop('budget_limited', '执行额度已用尽。');
    if (!final && next.observations?.issue) final = blocked(next.observations.issue.reason);
    if (!final && next.stalls >= 2) final = stop('paused', '连续两轮没有新进展。');
    if (!open(r, ctx)) return;
    if (final) {
      record(r, final.status, final);
      r.revoked = true;
      return { entries: [...event.entries, summaryEntry(r.goal)] };
    }
    record(r, 'continue', { ...next, continuations: g.continuations + 1 });
    return {
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: 'goal-v3-continue', display: false, content: prompt(r.goal) },
      ],
      continue: true,
    };
  });
  listen('agent_settled', (event, ctx, r) => {
    try {
      if (r.detached || r.storageError || !owns(r, ctx)) return;
      if (r.goal.status === 'active')
        record(r, 'paused', stop('paused', event.aborted ? '运行中止。' : '自动推进结束。'));
      ctx.ui?.notify?.(
        r.goal.status === 'complete' ? 'Goal · complete' : summary(r.goal),
        r.goal.status === 'complete' ? 'info' : 'warning',
      );
    } finally {
      dispose(r);
    }
  });
}
