import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "../../hooks/__fixtures__/react-hook-shim.mjs";

const react = fileURLToPath(new URL("../../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { react } });
const { useGoalPanel } = await jiti.import("./useGoalPanel.ts");
const { AgentEventConnection } = await jiti.import("../../lib/agent-event-connection.ts");
const goal = {
  id: "g", revision: 1, objective: "first", status: "active", reason: "", progress: "", result: "",
  elapsedMs: 400, items: [], percent: null, inputTokens: 0, outputTokens: null, children: 0,
};
const snapshot = { type: "goal_panel", binding: "original", goal };
const ok = () => Response.json({ success: true, data: null });
const refused = () => Response.json({ error: "refused" }, { status: 409 });

async function open(t, id) {
  let source;
  const connection = new AgentEventConnection({
    createSource() {
      source = { readyState: 1, close() { this.readyState = 2; }, send(event) { this.onmessage({ data: JSON.stringify(event) }); } };
      return source;
    },
    shouldMaintain: () => false, onEvent() {}, readinessTimeoutMs: 1000, reconnectDelayMs: 100,
  });
  t.after(() => connection.close());
  const ready = connection.ensureConnected(id);
  source.send({ type: "connected", sessionId: id });
  await ready;
  return source;
}

test("the hook uses an existing stream, ignores old callbacks and drops state when the stream closes", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => ok());
  const first = await open(t, "one");
  first.send(snapshot);
  const hook = renderHook(useGoalPanel, "one");
  hook.remount();
  assert.deepEqual(hook.result.goal, goal);
  const old = hook.result.action;
  const second = await open(t, "two");
  hook.rerender("two");
  assert.equal(hook.result.goal, null); // an older Router sends nothing
  await assert.rejects(old("resume"));
  second.send(snapshot);
  hook.flush();
  const beforeMove = hook.result.action;
  second.send({ ...snapshot, binding: "another-branch" });
  await assert.rejects(beforeMove("clear"));
  second.onerror();
  second.send(snapshot);
  hook.flush();
  assert.equal(hook.result.goal, null);
  const reconnected = await open(t, "two");
  reconnected.send({ ...snapshot, goal: { ...goal, elapsedMs: 1900 } });
  hook.flush();
  assert.equal(hook.result.goal.elapsedMs, 1900);
  await assert.rejects(beforeMove("pause"));
  const last = hook.result.action;
  hook.unmount();
  await assert.rejects(last("pause"));
  assert.equal(fetch.mock.callCount(), 0);
});

test("one typed POST, no double dispatch and no older response can replace SSE state", async t => {
  const pending = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async () => pending.promise);
  const stream = await open(t, "a/b");
  const hook = renderHook(useGoalPanel, "a/b");
  t.after(() => hook.unmount());
  stream.send(snapshot);
  hook.flush();
  const update = hook.result.action("update", "/goal clear");
  await assert.rejects(hook.result.action("clear"));
  hook.flush();
  assert.equal(hook.result.busy, true);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/agent/a%2Fb");
  assert.equal(options.method, "POST");
  assert.deepEqual(JSON.parse(options.body), {
    type: "goal_action", binding: snapshot.binding, id: goal.id, revision: 1, verb: "update", objective: "/goal clear",
  });
  const next = { ...goal, objective: "new", revision: 2 };
  stream.send({ ...snapshot, goal: next });
  hook.flush();
  assert.equal(hook.result.busy, true);
  pending.resolve(ok());
  await update;
  hook.flush();
  assert.deepEqual(hook.result.goal, next);
  assert.equal(hook.result.busy, false);
  fetch.mock.mockImplementation(async () => refused());
  await assert.rejects(hook.result.action("pause"), /refused/);
  hook.flush();
  assert.equal(hook.result.error, "refused");
  assert.equal(hook.result.busy, false);
  const late = Promise.withResolvers();
  fetch.mock.mockImplementation(async () => late.promise);
  const clear = hook.result.action("clear");
  stream.send({ ...snapshot, binding: "moved", goal: next });
  late.resolve(refused());
  await assert.rejects(clear);
  hook.flush();
  assert.equal(hook.result.error, null);
  assert.equal(hook.result.busy, false);
  stream.send({ ...snapshot, binding: "moved", goal: null });
  hook.flush();
  assert.equal(hook.result.goal, null);
});
