import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentCommandError, sendAgentCommand } = await jiti.import("../../lib/agent-client.ts");

function captureLogs(t) {
  const logs = [];
  t.mock.method(console, "error", (_prefix, context, error) => logs.push({ context, error }));
  return logs;
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("a failed command is logged with its operation, session and status, never its body", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const logs = captureLogs(t);

  globalThis.fetch = async () => jsonResponse({ error: "upstream exploded" }, 502);
  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "SECRET PROMPT TEXT" }),
    (error) => error instanceof AgentCommandError && error.status === 502,
  );

  const events = logs.splice(0);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.context.source, "agent-command");
  assert.equal(event.context.operation, "prompt");
  assert.equal(event.context.session_id, "session-id");
  assert.equal(String(event.context.status), "502");
  assert.equal(event.error.name, "AgentCommandError");
  assert.equal(event.error.message, "upstream exploded");
  assert.equal(JSON.stringify(event).includes("SECRET PROMPT TEXT"), false);
});

test("a network failure is logged and its original rejection is kept", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const logs = captureLogs(t);

  const transportError = new TypeError("connection reset");
  globalThis.fetch = async () => {
    throw transportError;
  };
  await assert.rejects(
    sendAgentCommand("session-id", { type: "get_state" }),
    (error) => error === transportError,
  );

  const [event] = logs.splice(0);
  assert.equal(event.context.source, "agent-command");
  assert.equal(event.context.operation, "get_state");
  assert.equal(event.context.session_id, "session-id");
  assert.equal(event.context.status, undefined);
  assert.equal(event.error.name, "TypeError");
  assert.equal(event.error.message, "connection reset");
});

test("a 2xx reply carrying an error is logged as one", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const logs = captureLogs(t);

  globalThis.fetch = async () => jsonResponse({ error: "no runtime", code: "prompt_rejected", accepted: false }, 200);
  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => (
      error instanceof AgentCommandError
      && error.status === 200
      && error.code === "prompt_rejected"
      && error.accepted === false
    ),
  );

  const [event] = logs.splice(0);
  assert.equal(event.context.operation, "prompt");
  assert.equal(String(event.context.status), "200");
  assert.equal(event.error.name, "AgentCommandError");
});

test("a 2xx reply that is not JSON is logged while the command's answer is unchanged", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const logs = captureLogs(t);

  globalThis.fetch = async () => new Response("<html>proxy</html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
  assert.equal(await sendAgentCommand("session-id", { type: "get_state" }), undefined);

  const [event] = logs.splice(0);
  assert.equal(event.context.source, "agent-command");
  assert.equal(event.context.operation, "get_state");
  assert.equal(String(event.context.status), "200");
  assert.equal(event.error.name, "SyntaxError");
});

test("expected refusals and clean replies are not logged", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const logs = captureLogs(t);

  globalThis.fetch = async () => jsonResponse({ error: "Directory does not exist: /gone" }, 400);
  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => error instanceof AgentCommandError && error.status === 400,
  );
  // A 5xx with a body that is not JSON is logged once, as its status.
  globalThis.fetch = async () => new Response("bad gateway", { status: 502 });
  await assert.rejects(
    sendAgentCommand("session-id", { type: "prompt", message: "hello" }),
    (error) => error instanceof AgentCommandError && error.status === 502,
  );
  const failures = logs.splice(0);
  assert.equal(failures.length, 1);
  assert.equal(String(failures[0].context.status), "502");

  globalThis.fetch = async () => jsonResponse({ success: true, data: { isStreaming: false } }, 200);
  assert.deepEqual(await sendAgentCommand("session-id", { type: "get_state" }), { isStreaming: false });
  assert.deepEqual(logs.splice(0), []);
});
