import assert from "node:assert/strict";
import test from "node:test";
import { deferred, jiti, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

const { toClientAgentEvent } = await jiti.import("@/lib/agent-event-wire");
const { buildSessionContext } = await jiti.import("@/lib/session-reader");
const entry = {
  type: "custom_message", id: "e7", parentId: null, timestamp: new Date(1000).toISOString(),
  customType: "goal-v3-summary", display: true, content: "**交付**\n\n耗时 12s",
  details: { goalId: "g1", revision: 7, status: "complete" },
};
const context = buildSessionContext([entry], entry.id);
const delivered = (sid) => sessionRead(sid, { context, leafId: entry.id, snapshotRevision: entry.id });

for (const prompt of [false, true]) {
  test(`a ${prompt ? "prompt" : "standalone run"} shows the boundary entry even if agent_end's read lands last`, async (t) => {
    const ends = [];
    const { hook, server, emit, step } = await renderSession(t, { props: { onAgentEnd: (end) => ends.push(end) } });
    if (prompt) await hook.result.handleSend("/goal run");
    await emit({ type: "agent_start" });
    const stale = deferred();
    server.read = () => stale.promise;
    await emit({ type: "agent_end" });
    // agent_before_settle commits the entry without a message_end. The wire omits it.
    assert.equal(toClientAgentEvent({ type: "entry_appended", entry }), null);
    server.read = delivered;
    await emit({ type: "agent_settled", aborted: false });
    assert.deepEqual(hook.result.messages, context.messages);
    if (prompt) await emit({ type: "prompt_done" });
    assert.equal(ends.length, 1);
    let extraReads = 0;
    server.read = (sid) => { extraReads++; return delivered(sid); };
    stale.resolve(sessionRead("s1"));
    await step();
    assert.equal(extraReads, 0, "the settled history already superseded this read");
    assert.equal(hook.result.agentRunning, false);
    assert.deepEqual(hook.result.messages, context.messages);
    assert.deepEqual(hook.result.entryIds, [entry.id]);
  });
}

test("a failed agent_end read cannot cover a newer delivery with a session error", async (t) => {
  const { hook, server, emit, step } = await renderSession(t);
  const stale = deferred();
  server.read = () => stale.promise;
  await emit({ type: "agent_start" }, { type: "agent_end" });
  server.read = delivered;
  await emit({ type: "agent_settled", aborted: false });
  stale.reject(new Error("old connection closed"));
  await step();
  assert.equal(hook.result.error, null);
  assert.deepEqual(hook.result.messages, context.messages);
});

test("a stream joining at settlement reads the delivery without announcing a run it missed", async (t) => {
  const ends = [];
  const { hook, server, emit } = await renderSession(t, { props: { onAgentEnd: (end) => ends.push(end) } });
  server.read = delivered;
  await emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(hook.result.messages, context.messages);
  assert.deepEqual(ends, []);
});

test("idle reconciliation recovers a delivery when the stream misses agent_settled", async (t) => {
  const { hook, server, emit, step } = await renderSession(t);
  const stale = deferred();
  server.read = () => stale.promise;
  await emit({ type: "agent_start" }, { type: "agent_end" });
  server.read = delivered;
  window.dispatchEvent(new Event("online"));
  await step();
  assert.equal(hook.result.agentRunning, false);
  assert.deepEqual(hook.result.messages, context.messages);
  stale.resolve(sessionRead("s1"));
  await step();
  assert.deepEqual(hook.result.entryIds, [entry.id]);
});

test("a late mount read cannot erase a manual delivery made by a command without an agent run", async (t) => {
  const mount = deferred();
  const { hook, server, emit, step } = await renderSession(t, { server: { read: () => mount.promise } });
  await hook.result.handleSend("/goal confirm");
  server.read = delivered;
  const end = { type: "message_end", message: context.messages[0] };
  await emit(end, end);
  assert.equal(hook.result.messages.filter((m) => m.role === "custom").length, 1);
  await emit({ type: "prompt_done" });
  mount.resolve(sessionRead("s1"));
  await step();
  assert.deepEqual(hook.result.messages, context.messages);
  assert.deepEqual(hook.result.entryIds, [entry.id]);
});

test("a manual delivery already in history is not appended again by message_end", async (t) => {
  const { hook, emit } = await renderSession(t, { server: { read: delivered } });
  await emit({ type: "agent_start" });
  const end = { type: "message_end", message: { ...context.messages[0], timestamp: 2000 } };
  await emit(end, end);
  assert.deepEqual(hook.result.messages, context.messages);
  assert.deepEqual(hook.result.entryIds, [entry.id]);
});
