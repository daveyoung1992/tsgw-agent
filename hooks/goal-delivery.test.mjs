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
    const { hook, server, emit, step } = await renderSession(t);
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
    stale.resolve(sessionRead("s1"));
    await step();
    assert.equal(hook.result.agentRunning, false);
    assert.deepEqual(hook.result.messages, context.messages);
    assert.deepEqual(hook.result.entryIds, [entry.id]);
  });
}

test("a manual delivery already in history is not appended again by message_end", async (t) => {
  const { hook, emit } = await renderSession(t, { server: { read: delivered } });
  await emit({ type: "agent_start" });
  const end = { type: "message_end", message: { ...context.messages[0], timestamp: 2000 } };
  await emit(end, end);
  assert.deepEqual(hook.result.messages, context.messages);
  assert.deepEqual(hook.result.entryIds, [entry.id]);
});
