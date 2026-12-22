import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { registerManagedGoal } from '../src/core/goal-bridge.js';

const current = 'pi-web.goal-control.v1';
const legacy = 'pi-agent-router.goal-control.v1';
const sessionId = 'goal-control-session';
const v1 = 'toolkit:goal:v1';
const v3 = 'toolkit:goal:v3';

function control() {
  const unsubscribe = mock.fn();
  return {
    activeInput: () => false,
    hasChildren: () => false,
    subscribeStop: mock.fn(() => unsubscribe),
    unsubscribe,
  };
}

function fixture(listeners = {}) {
  const emitted = [];
  const entries = [];
  const handlers = new Map();
  const commands = [];
  const tools = [];
  let activeTools = ['update_goal'];
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
      getBranch: () => entries,
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
  registerManagedGoal({
    events: {
      emit(channel, request) {
        assert.equal(request.sessionId, sessionId);
        emitted.push(channel);
        return listeners[channel]?.(request);
      },
    },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
    },
    registerCommand: (name, def) => commands.push({ name, ...def }),
    registerTool: (def) => tools.push(def),
    getCommands: () => commands,
    getAllTools: () => tools,
    getActiveTools: () => activeTools,
    setActiveTools(names) {
      activeTools = names;
    },
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', customType, data });
    },
    sendMessage() {},
  });
  function lifecycle(name) {
    for (const handler of handlers.get(name)) handler({}, ctx);
  }
  return {
    emitted,
    start: () => lifecycle('session_start'),
    shutdown: () => lifecycle('session_shutdown'),
    async goalType() {
      await commands.find(({ name }) => name === 'goal').handler('verify channel', ctx);
      const entry = entries.at(-1);
      assert.equal(entry?.data.status, 'active');
      return entry.customType;
    },
  };
}

test('uses the public channel without emitting on the legacy channel when both are available', async () => {
  const preferred = control();
  const fallback = control();
  const run = fixture({
    [current]: ({ accept }) => accept(preferred),
    [legacy]: ({ accept }) => accept(fallback),
  });
  run.start();
  assert.deepEqual(run.emitted, [current]);
  assert.equal(preferred.subscribeStop.mock.callCount(), 1);
  assert.equal(fallback.subscribeStop.mock.callCount(), 0);
  assert.equal(await run.goalType(), v3);
});

test('uses a legacy-only host after the public emit returns without a receipt', async () => {
  const fallback = control();
  const run = fixture({ [legacy]: ({ accept }) => accept(fallback) });
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  assert.equal(fallback.subscribeStop.mock.callCount(), 1);
  assert.equal(await run.goalType(), v3);
});

test('retains the v1 command with neither bridge', async () => {
  const run = fixture();
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  assert.equal(await run.goalType(), v1);
});

test('ignores returned controls and promises from the event bus', async () => {
  const candidate = control();
  const run = fixture({
    [current]: () => candidate,
    [legacy]: async () => candidate,
  });
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  assert.equal(await run.goalType(), v1);
  assert.equal(candidate.subscribeStop.mock.callCount(), 0);
});

test('falls back when the primary receipt lacks a synchronous subscription', async () => {
  const candidate = control();
  const fallback = control();
  const run = fixture({
    [current]: ({ accept }) => {
      accept({ subscribeStop: candidate.subscribeStop });
      accept(Promise.resolve(candidate));
      accept({ ...candidate, then: () => assert.fail('a receipt must not be awaited') });
      accept({ ...candidate, subscribeStop: async () => candidate.unsubscribe });
    },
    [legacy]: ({ accept }) => accept(fallback),
  });
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  assert.equal(candidate.subscribeStop.mock.callCount(), 0);
  assert.equal(fallback.subscribeStop.mock.callCount(), 1);
  assert.equal(await run.goalType(), v3);
});

test('closes the public receipt window before emitting on the legacy channel', async () => {
  const late = control();
  const fallback = control();
  let acknowledgePublic;
  const run = fixture({
    [current]: ({ accept }) => {
      acknowledgePublic = accept;
    },
    [legacy]: ({ accept }) => {
      acknowledgePublic(late);
      accept(fallback);
    },
  });
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  assert.equal(late.subscribeStop.mock.callCount(), 0);
  assert.equal(fallback.subscribeStop.mock.callCount(), 1);
  assert.equal(await run.goalType(), v3);
});

test('ignores acknowledgments from either channel after awaiting a microtask', async () => {
  const late = control();
  const pending = [];
  const respondLater = ({ accept }) => {
    const response = Promise.resolve().then(() => accept(late));
    pending.push(response);
    return response;
  };
  const run = fixture({ [current]: respondLater, [legacy]: respondLater });
  run.start();
  assert.deepEqual(run.emitted, [current, legacy]);
  await Promise.all(pending);
  assert.equal(late.subscribeStop.mock.callCount(), 0);
  assert.equal(await run.goalType(), v1);
});

test('keeps the first valid receipt through duplicates and releases it on the next session start', async () => {
  const first = control();
  const duplicate = control();
  let acknowledge;
  const run = fixture({
    [current]: ({ accept }) => {
      if (acknowledge) return acknowledge(duplicate);
      acknowledge = accept;
      accept({ ...first, subscribeStop: () => undefined });
      const selected = {
        ...first,
        subscribeStop(listener) {
          accept(duplicate);
          return first.subscribeStop(listener);
        },
      };
      accept(selected);
      accept(selected);
      accept(duplicate);
    },
  });
  run.start();
  assert.deepEqual(run.emitted, [current]);
  assert.equal(first.subscribeStop.mock.callCount(), 1);
  assert.equal(duplicate.subscribeStop.mock.callCount(), 0);
  run.start();
  assert.deepEqual(run.emitted, [current, current, legacy]);
  assert.equal(first.unsubscribe.mock.callCount(), 1);
  assert.equal(duplicate.subscribeStop.mock.callCount(), 0);
  assert.equal(await run.goalType(), v1);
  run.shutdown();
  assert.equal(first.unsubscribe.mock.callCount(), 1);
});
