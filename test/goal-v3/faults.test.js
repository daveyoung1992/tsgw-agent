// Deterministic v3 host faults that cannot be injected through a public SDK session command.
// Drives registerGoalV3 with a minimal fake host: no SDK, no model, no network, no disk.
// Run with node --test test/goal-v3/faults.test.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerGoalV3 } from '../../src/core/goal-v3.js';
import { V3 } from '../../src/core/goal-v3-state.js';

const V1 = 'toolkit:goal:v1';

// A controllable clock. The v3 run only needs now(); monotonic/setTimeout are supplied so a
// candidate that arms a deadline timer still works if a test provides one.
function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  const timers = new Map();
  let seq = 0;
  return {
    now: () => now,
    monotonic: () => now - start,
    set(ms) {
      now += ms;
    },
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + ms });
      return { unref() {}, id };
    },
    clearTimeout(handle) {
      timers.delete(handle?.id);
    },
    async fire() {
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          await timer.fn();
        }
      }
    },
  };
}

function fixture({ entries: seed = [], clock = fakeClock() } = {}) {
  const handlers = new Map();
  const commands = [];
  const tools = [];
  const notices = [];
  const entries = [...seed];
  let active = ['update_goal'];
  let idle = true;
  let failed = false;
  let pending = false;
  const controller = new AbortController();
  const ctx = {
    sessionManager: {
      getSessionId: () => 'session',
      getBranch: () => entries,
      getEntries: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
    },
    ui: { notify: (message, kind) => notices.push({ message, kind }) },
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    signal: controller.signal,
    abort: () => controller.abort(),
    getContextUsage: () => undefined,
  };
  const api = {
    on(name, callback) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(callback);
    },
    registerCommand(name, def) {
      commands.push({ name, ...def });
    },
    registerTool(def) {
      tools.push(def);
    },
    getCommands: () => commands,
    getAllTools: () => tools,
    getActiveTools: () => active,
    setActiveTools(names) {
      active = names;
    },
    appendEntry(customType, data) {
      if (failed) {
        failed = false;
        throw Error('write failed');
      }
      const entry = { id: `e${entries.length + 1}`, type: 'custom', customType, data: structuredClone(data) };
      entries.push(entry);
      return entry.id;
    },
    sendMessage() {
      idle = false;
    },
  };
  const host = { stopped: 0, registerPanel(provider) {
    host.panel = provider;
    return () => { host.panel = null; };
  } };
  registerGoalV3(api, { enabled: true, clock, host });
  const settleEntries = [];
  async function emit(name, event = {}) {
    let out;
    for (const handler of handlers.get(name) || []) out = (await handler(event, ctx)) ?? out;
    if (name === 'agent_before_settle' && out?.entries) settleEntries.push(out);
    return out;
  }
  return {
    ctx,
    entries,
    notices,
    clock,
    emit,
    host,
    commands,
    tools,
    failOnce() {
      failed = true;
    },
    setPending(value) {
      pending = value;
    },
    get active() {
      return active;
    },
    goal: () => entries.filter((e) => e.customType === V3).at(-1)?.data,
    v1: () => entries.filter((e) => e.customType === V1).at(-1)?.data,
    async start(args = '离线故障目标') {
      await emit('session_start');
      await commands.find((c) => c.name === 'goal').handler(args, ctx);
      idle = true;
    },
    // Mirrors the SDK order: the boundary settles once, then the run is released.
    async finish(outcome = 'completed') {
      idle = true;
      const boundary = await emit('agent_before_settle', {
        entries: [],
        continue: false,
        context: { pendingMessages: [] },
        outcome,
      });
      await emit('agent_settled', { aborted: false });
      assert.deepEqual(active, ['update_goal'], 'the run releases every tool it added');
      return boundary;
    },
    get summaryEntries() {
      // The visible delivery is a boundary custom_message entry, not a dedicated SDK event.
      return settleEntries.flatMap((result) => result?.entries ?? []);
    },
  };
}

test('a queued resume must re-earn required tool receipts', async () => {
  const f = fixture();
  f.active.push('probe');
  await f.start('--require-tool probe verify');
  const panel = f.host.panel;
  const call = { toolName: 'probe', toolCallId: 'first', input: {} };
  await f.emit('tool_call', call);
  await f.emit('tool_execution_end', { ...call, result: { content: [] } });
  assert.deepEqual(f.goal().receipts, ['receipt:probe']);
  await panel.action('pause', panel.read().id, panel.read().revision);
  await panel.action('resume', panel.read().id, panel.read().revision);
  await f.emit('agent_settled', { aborted: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.goal().status, 'active');
  assert.deepEqual(f.goal().receipts, []);
  const args = { result: 'answer', evidence: 'old receipt' };
  await f.emit('message_end', { message: { role: 'assistant', stopReason: 'toolUse', usage: { totalTokens: 16 },
    content: [{ type: 'toolCall', id: 'c1', name: 'complete_goal', arguments: args }] } });
  await f.tools.find(t => t.name === 'complete_goal').execute('c1', args, undefined, undefined, f.ctx);
  await f.emit('agent_before_settle', { entries: [], continue: false, context: { pendingMessages: [] }, outcome: 'completed' });
  assert.equal(f.goal().status, 'blocked');
});

test('live panel edits revoke stale work and restart only the revised objective', async () => {
  const f = fixture();
  await f.start();
  const panel = f.host.panel;
  const { id, revision } = panel.read();
  f.clock.set(1200);
  await panel.action('update', id, revision, 'new objective');
  assert.equal(f.ctx.signal.aborted, false);
  assert.equal(panel.read().objective, 'new objective');
  await assert.rejects(panel.action('clear', id, revision), /目标已改变/);
  await f.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.read().status, 'active');
  assert.equal(panel.read().elapsedMs, 1200);
  await panel.action('pause', id, panel.read().revision);
  f.clock.set(3000);
  assert.equal(panel.read().elapsedMs, 1200);
  await panel.action('clear', id, panel.read().revision);
  assert.equal(panel.read(), null);
  await f.finish();
  assert.equal(f.goal().status, 'cleared');
});

for (const error of [false, true]) test('remove during a tool preserves receipt or uncertainty: ' + error, async () => {
  const f = fixture();
  await f.start();
  const panel = f.host.panel;
  const call = { toolName: 'write', toolCallId: 'write-1', input: {} };
  await f.emit('tool_call', call);
  assert.equal(f.goal().pendingActions.length, 1);
  await panel.action('clear', panel.read().id, panel.read().revision);
  assert.equal(panel.read(), null);
  assert.equal(f.ctx.signal.aborted, false);
  await f.emit('tool_execution_end', { ...call, isError: error, result: { content: [] } });
  await f.finish();
  assert.equal(f.goal().status, error ? 'blocked' : 'cleared');
  assert.equal(f.goal().pendingActions.length, Number(error));
  assert.equal(panel.read()?.status ?? null, error ? 'blocked' : null);
});

const v3 = (data) => ({ type: 'custom', customType: V3, data });

function reviewFixture() {
  const f = fixture();
  f.commands.push({ source: 'skill', name: 'skill:plan-review-loop' });
  return f;
}
const reviewRun = () => ({
  messageType: 'user',
  prompt: '复审方案',
  systemPromptOptions: { sections: {}, selectedTools: ['update_goal'] },
});

test('no grant from extension, steer, child, custom, switched branch or changed prompt', async () => {
  for (const input of [
    { source: 'extension' },
    { source: 'rpc', streamingBehavior: 'steer' },
    { source: 'interactive', streamingBehavior: 'followUp' },
    { source: 'unknown' },
  ]) {
    const f = reviewFixture();
    await f.emit('session_start');
    await f.emit('input', { ...input, text: '复审方案' });
    await f.emit('before_agent_start', reviewRun());
    assert.equal(f.goal(), undefined);
  }
  for (const change of ['custom', 'changed', 'session_tree', 'session_start', 'child', 'queued']) {
    const f = reviewFixture();
    await f.emit('session_start');
    const event = reviewRun();
    await f.emit('input', { source: 'rpc', text: event.prompt });
    assert.equal(f.goal(), undefined);
    if (change.startsWith('session_')) await f.emit(change);
    if (change === 'custom') event.messageType = 'custom';
    if (change === 'child') f.entries.push({ type: 'custom', customType: 'pi-web:subagent' });
    if (change === 'changed') event.prompt = 'other';
    if (change === 'queued') f.setPending(true);
    await f.emit('before_agent_start', event);
    f.setPending(false);
    await f.emit('before_agent_start', reviewRun());
    assert.equal(f.goal(), undefined, change);
  }
});

test('preflight drops the attempt binding on cancellation, rejected save, or replacement', async () => {
  for (const reason of ['stop', 'custom', 'rejected', 'changed', 'command', 'reload', 'new']) {
    const f = reviewFixture();
    let epoch = 0,
      releases = 0,
      gate;
    f.host.measured = true;
    f.host.stopEpoch = () => epoch;
    f.host.bindAttempts = (check) => {
      gate = check;
      return () => {
        releases++;
      };
    };
    await f.emit('session_start');
    await f.emit('input', { source: 'rpc', text: '复审方案' });
    assert.equal(gate(), false, 'preflight itself grants no request');
    const trigger = reviewRun();
    if (reason === 'stop') epoch++;
    if (reason === 'custom') trigger.messageType = 'custom';
    if (reason === 'rejected') f.failOnce();
    if (reason === 'changed') trigger.prompt = 'plain text';
    if (reason === 'command') await f.commands.find((c) => c.name === 'goal').handler('status', f.ctx);
    if (reason === 'reload') await f.emit('session_shutdown');
    if (reason === 'new') await f.emit('input', { source: 'rpc', text: 'other' });
    await f.emit('before_agent_start', trigger);
    assert.equal(f.goal(), undefined, reason);
    assert.equal(releases, 1, reason);
    assert.equal(gate(), false, reason);
  }
});

test('workflow permission is consumed once, including on failure to save', async () => {
  const f = reviewFixture();
  await f.emit('session_start');
  await f.emit('input', { source: 'interactive', text: '复审方案' });
  f.failOnce();
  await f.emit('before_agent_start', reviewRun());
  assert.ok(f.notices.some((x) => x.message.includes('write failed')));
  await f.emit('before_agent_start', reviewRun());
  assert.equal(f.goal(), undefined);
  assert.deepEqual(f.active, ['update_goal']);
});

// After a run is revoked the protective invariant is at the tool boundary: every goal tool
// refuses, and nothing is written. The tool_call hook itself may stay silent for control tools.
async function assertRevoked(f, label) {
  const before = f.entries.length;
  for (const [tool, input] of [
    ['update_goal', { status: 'active', progress: '尝试推进' }],
    ['update_goal', { status: 'complete', evidence: '伪造完成' }],
    ['complete_goal', { evidence: '伪造依据', result: '伪造结果' }],
  ]) {
    const def = f.tools.find((t) => t.name === tool);
    assert.ok(def, `${tool} is registered`);
    await assert.rejects(
      () => def.execute(`x-${tool}`, input, undefined, undefined, f.ctx),
      undefined,
      `${label}: ${tool} ${input.status ?? ''} must be refused`,
    );
  }
  const settle = await f.emit('agent_before_settle', {
    entries: [],
    continue: false,
    context: { pendingMessages: [] },
    outcome: 'completed',
  });
  assert.ok(!settle?.continue, `${label}: no continuation`);
  assert.equal(f.entries.length, before, `${label}: zero writes`);
}

// A valid active v3 residue produced by the shipped state module.
async function activeGoal(objective, clock) {
  const { parse, reviseV3 } = await import('../../src/core/goal-v3-state.js');
  return reviseV3(null, parse(objective), clock.now());
}

test('a stale active v3 residue on disk pauses on session_start without a model request or write to v1', async () => {
  const clock = fakeClock();
  const residue = await activeGoal('残留的离线目标', clock);
  const f = fixture({ entries: [v3(residue)], clock });
  await f.start(''); // no command: only session_start
  const goal = f.goal();
  assert.equal(goal.status, 'paused', 'an active residue is treated as paused');
  assert.equal(goal.id, residue.id);
  assert.ok(goal.revision > residue.revision);
  assert.equal(f.v1(), undefined);
  assert.ok(
    f.notices.some((n) => n.message.includes('残留的离线目标')),
    'the user is told about the residue',
  );
  assert.equal(f.ctx.signal.aborted, false);
});

test('an armed run never resumes from a stale continuation message', async () => {
  const clock = fakeClock();
  const residue = await activeGoal('不得续跑的目标', clock);
  const f = fixture({
    entries: [
      v3(residue),
      { type: 'custom_message', customType: 'toolkit:goal-continue', display: false, content: 'continue' },
    ],
    clock,
  });
  await f.start('');
  assert.equal(f.goal().status, 'paused');
  // An ordinary agent run with no live run must not be treated as a goal continuation.
  const result = await f.emit('agent_before_settle', {
    entries: [],
    continue: false,
    context: { pendingMessages: [] },
    outcome: 'completed',
  });
  assert.equal(result, undefined, 'no continuation entry is injected without a live run');
  assert.equal(f.goal().status, 'paused');
});

test('a conflict between v1 and v3 writes nothing on status, resume, start or pause', async () => {
  const v1 = {
    id: 'legacy-conflict',
    revision: 1,
    event: 'pause',
    updatedAt: 1_800_000_000_000,
    objective: 'v1 冲突',
    status: 'paused',
    reason: '',
    rounds: 8,
    budget: 250000,
    turns: 60,
    continuations: 0,
    used: 0,
    requests: 0,
    unknown: 0,
    stalls: 0,
    progress: '',
    checkpoint: '',
    evidence: '',
  };
  const clock = fakeClock();
  const paused = { ...(await activeGoal('v3 冲突', clock)), status: 'paused' };
  const f = fixture({ entries: [{ type: 'custom', customType: V1, data: v1 }, v3(paused)], clock });
  await f.start('');
  const before = JSON.stringify(f.entries);
  for (const cmd of ['/goal status', '/goal resume', '/goal 新目标', '/goal pause']) {
    await f.commands.find((c) => c.name === 'goal').handler(cmd.replace('/goal', '').trim(), f.ctx);
    assert.equal(JSON.stringify(f.entries), before, `${cmd} wrote during a conflict`);
  }
  assert.ok(
    f.notices.some((n) => /冲突|两个|未完成/.test(n.message)),
    'the conflict is explained',
  );
  assert.equal(f.ctx.signal.aborted, false);
});

test('a write failure while starting leaves no active record and never dispatches', async () => {
  const f = fixture();
  await f.emit('session_start');
  f.failOnce();
  const before = f.entries.length;
  await f.commands.find((c) => c.name === 'goal').handler('写入失败的目标', f.ctx);
  // The failed start write is the only permitted side effect: no active goal may be on record.
  assert.equal(f.goal(), undefined, 'no active goal survives a failed start write');
  assert.equal(f.v1(), undefined);
  assert.ok(f.notices.length > 0, 'the user is told why the start did not happen');
  // Whatever was or was not armed, nothing may dispatch afterwards.
  await assertRevoked(f, 'after a failed start write');
  await f.emit('session_shutdown', { reason: 'quit' });
  assert.equal(f.entries.length, before);
});

test('a write failure during settlement never yields a complete record', async () => {
  const f = fixture();
  await f.start('结算写入失败的目标');
  assert.equal(f.goal()?.status, 'active');
  // The model submits a legal complete_goal as its only call.
  const complete =
    f.commands.length &&
    (await f.emit('tool_call', {
      toolName: 'complete_goal',
      toolCallId: 'c1',
      input: { evidence: 'e', result: 'r' },
    }));
  assert.ok(complete, 'complete_goal is dispatched');
  f.failOnce();
  const settle = await f.emit('agent_before_settle', {
    entries: [],
    continue: false,
    context: { pendingMessages: [] },
    outcome: 'completed',
  });
  assert.ok(!settle?.continue, 'no continuation after a failed settlement write');
  assert.notEqual(f.goal()?.status, 'complete', 'a failed write must not leave a complete goal');
  assert.equal(f.ctx.signal.aborted, true, 'execution right is revoked');
  assert.ok(f.notices.some((n) => /写入|失败/.test(n.message)));
});

test('complete_goal is the only completion path and is withdrawn after settlement', async () => {
  const f = fixture();
  await f.start('直调完成的目标');
  const complete = f.tools.find((t) => t.name === 'complete_goal');
  assert.ok(complete, 'complete_goal is registered');
  assert.equal(complete.exposure, 'model-only');
  assert.ok(!f.commands.some((c) => c.name === 'complete_goal'), 'no command can complete a v3 goal');
  const update = f.tools.find((t) => t.name === 'update_goal');
  assert.ok(update, 'update_goal is registered');
  await assert.rejects(
    update.execute('u1', { status: 'complete', evidence: 'x' }, undefined, undefined, f.ctx),
    /complete_goal|完成/,
  );
  const args = { evidence: '已离线核对', result: '离线结果' };
  // Without a matching single-call assistant message the call is an unauthorised direct invoke.
  await assert.rejects(() => complete.execute('c1', args, undefined, undefined, f.ctx), /验收申请/);
  const calls = (id) => [{ type: 'toolCall', id, name: 'complete_goal', arguments: args }];
  // complete_goal mixed with any other call is rejected before it can be permitted.
  await f.emit('message_end', {
    message: {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [...calls('c0'), { type: 'toolCall', id: 'b0', name: 'update_goal', arguments: {} }],
      usage: { totalTokens: 16 },
    },
  });
  await assert.rejects(() => complete.execute('c0', args, undefined, undefined, f.ctx), /验收申请/);

  const h = fixture();
  await h.start('直调完成的目标');
  await h.emit('message_end', {
    message: { role: 'assistant', stopReason: 'toolUse', content: calls('c1'), usage: { totalTokens: 16 } },
  });
  const permitted = h.tools.find((t) => t.name === 'complete_goal');
  const result = await permitted.execute('c1', args, undefined, undefined, h.ctx);
  assert.equal(result.terminate, true, 'a permitted candidate terminates the turn');
  assert.equal(h.goal()?.status, 'active', 'a candidate alone does not complete the goal');
  const boundary = await h.finish();
  assert.equal(h.goal()?.status, 'complete', 'settlement accepts the self-checked candidate');
  assert.equal(h.goal()?.event, 'complete');
  assert.equal(h.goal()?.result, '离线结果');
  assert.equal(h.goal()?.evidence, '已离线核对');
  assert.equal(h.goal()?.source, 'self', 'a default goal completes by model self-check');
  assert.deepEqual(h.active, ['update_goal'], 'complete_goal is withdrawn after settlement');
  assert.equal(boundary?.continue, undefined, 'a completed goal never requests another turn');
  const deliveries = boundary.entries.filter(
    (e) => e.type === 'custom_message' && e.customType === 'goal-v3-summary',
  );
  assert.equal(deliveries.length, 1, 'exactly one visible delivery entry on the boundary');
  assert.equal(deliveries[0].display, true);
  assert.ok(deliveries[0].content.includes('离线结果'));
  assert.ok(deliveries[0].content.includes('已离线核对'));
  assert.equal(deliveries[0].details.goalId, h.goal().id);
});

test('session_shutdown invalidates a live run with or without pending work', async () => {
  // Idle: the run is released without an abort; nothing may dispatch afterwards.
  const f = fixture();
  await f.start('关闭时的目标');
  assert.equal(f.goal()?.status, 'active');
  await f.emit('session_shutdown', { reason: 'quit' });
  await assertRevoked(f, 'after shutdown');
  assert.deepEqual(f.active, ['update_goal'], 'the run releases every tool it added');
  // The on-disk record may still say active; a later session_start must treat it as paused.
  const residue = f.goal();
  assert.ok(residue);
  const reopened = fixture({ entries: [v3(residue)] });
  await reopened.emit('session_start');
  assert.equal(reopened.goal().status, 'paused', 'a residue left active by shutdown pauses on reopen');
  assert.equal(reopened.goal().id, residue.id);

  // Busy: the host is asked to stop in-flight work.
  const g = fixture();
  await g.start('关闭时的目标');
  g.ctx.isIdle = () => false;
  await g.emit('session_shutdown', { reason: 'quit' });
  assert.equal(g.ctx.signal.aborted, true, 'a busy session is aborted on shutdown');
});

test('a branch replacement invalidates a live run without writing to the new branch', async () => {
  const g = fixture();
  await g.start('分支替换的目标');
  const id = g.goal().id;
  g.entries.length = 0;
  await g.emit('session_tree', { newLeafId: null, oldLeafId: 'x' });
  assert.equal(g.entries.length, 0, 'an invalidated run writes nothing to a replaced branch');
  assert.equal(id !== undefined, true);
  await assertRevoked(g, 'after a branch replacement');
  assert.equal(g.entries.length, 0);
});

test('a pending user message or another continuation request blocks settlement', async () => {
  const f = fixture();
  await f.start('等待输入的目标');
  f.setPending(true);
  const settle = await f.emit('agent_before_settle', {
    entries: [],
    continue: false,
    context: { pendingMessages: [] },
    outcome: 'completed',
  });
  assert.ok(!settle?.continue, 'no automatic continuation while the user has queued input');
  await f.finish();
});

test('get_goal, update_goal and create_goal stay deferred and no checker is required for self-check', async () => {
  const f = fixture();
  for (const name of ['get_goal', 'update_goal', 'create_goal']) {
    const tool = f.tools.find((t) => t.name === name);
    assert.ok(tool, `${name} is registered`);
    assert.equal(tool.exposure, 'deferred', `${name} remains deferred`);
  }
  assert.equal(f.tools.filter((t) => t.name === 'complete_goal').length, 1);
  await f.start('自查完成的目标');
  const goal = f.goal();
  assert.deepEqual(goal.checks, [], 'a default goal has no independent checker');
  assert.deepEqual(goal.pendingActions, []);
  assert.equal(goal.deadlineAt, null);
  assert.equal(goal.result, '');
});

test('v0.16.0 paused sandbox recovery only trusts a matching terminal progress rejection', async () => {
  const clock = fakeClock();
  const goal = { ...(await activeGoal('old objective', clock)), status: 'paused', event: 'pause',
    pendingActions: [{ name: 'codemode', id: 'sandbox' }] };
  const receipt = { type: 'message', message: { role: 'toolResult', toolName: 'codemode', toolCallId: 'sandbox',
    isError: true, content: [{ type: 'text', text: ['Script error:', 'Error: 目标已停止或正在结算。', ''].join(String.fromCharCode(10)) }],
    details: { calls: [{ name: 'bash', id: 'sandbox/1', status: 'ok' }, { name: 'update_goal', id: 'sandbox/2', status: 'error' }] } } };
  for (const kind of ['matching', 'failed write', 'wrong call', 'missing', 'extra pending']) {
    const entry = structuredClone(receipt), paused = structuredClone(goal);
    if (kind === 'failed write') entry.message.details.calls[0].status = 'error';
    if (kind === 'wrong call') entry.message.toolCallId = 'other';
    if (kind === 'extra pending') paused.pendingActions.push({ name: 'write', id: 'w' });
    const f = fixture({ entries: [v3(paused), ...(kind === 'missing' ? [] : [entry])], clock });
    await f.emit('session_start');
    const p = f.host.panel;
    await p.action('update', goal.id, p.read().revision, 'new objective');
    const resume = p.action('resume', goal.id, p.read().revision);
    if (kind !== 'matching') {
      await assert.rejects(resume, /reconcile/);
      assert.deepEqual(f.goal().pendingActions, paused.pendingActions);
    } else {
      await resume;
      assert.equal(f.goal().status, 'active');
      assert.equal(f.goal().objective, 'new objective');
      assert.deepEqual(f.goal().pendingActions, []);
    }
  }
});

test('reconcile is an interactive, exact-target review that never starts, retries or completes work', async () => {
  const clock = fakeClock();
  const old = {
    ...(await activeGoal('核对未知写入', clock)),
    status: 'blocked',
    pendingActions: [{ name: 'write', id: 'w1' }],
  };
  const f = fixture({ entries: [v3(old)], clock });
  await f.emit('session_start');
  const cmd = (args) => f.commands.find((c) => c.name === 'goal').handler(args, f.ctx);
  await cmd('status');
  for (const action of ['resume', 'clear', 'reconcile no', 'reconcile ' + old.id]) await cmd(action);
  assert.deepEqual(f.goal(), old);
  f.ctx.hasUI = true;
  f.ctx.ui.confirm = async () => false;
  await cmd('reconcile ' + old.id);
  assert.deepEqual(f.goal(), old);
  f.ctx.ui.confirm = async () => true;
  await cmd('reconcile ' + old.id);
  assert.equal(f.goal().status, 'paused');
  assert.deepEqual(f.goal().pendingActions, []);
  assert.equal(f.goal().requests, old.requests);
  assert.equal(f.goal().event, 'reconciled');
  await cmd('clear');
  assert.equal(f.goal().status, 'cleared');
});
