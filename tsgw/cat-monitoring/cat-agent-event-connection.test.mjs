import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentEventConnection } = await jiti.import("../../lib/agent-event-connection.ts");

function captureLogs(t) {
  const logs = [];
  t.mock.method(console, "error", (_prefix, context, error) => logs.push({ context, error }));
  return logs;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

class FakeEventSource {
  readyState = CONNECTING;
  onmessage = null;
  onerror = null;
  closeCount = 0;

  open() { this.readyState = OPEN; }
  message(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
  error() {
    this.readyState = CLOSED;
    this.onerror?.(new Event("error"));
  }
  close() {
    this.readyState = CLOSED;
    this.closeCount += 1;
  }
}

function createHarness({ readinessTimeoutMs = 100, reconnectDelayMs = 5, staleAfterMs, createSource } = {}) {
  const sources = [];
  const events = [];
  const unexpectedErrors = [];
  let activeSession = "session-a";
  let demand = false;
  const connection = new AgentEventConnection({
    createSource(sessionId) {
      if (createSource) return createSource(sessionId);
      const source = new FakeEventSource();
      source.sessionId = sessionId;
      sources.push(source);
      return source;
    },
    onEvent(event) { events.push(event); },
    shouldMaintain: (sessionId) => demand && sessionId === activeSession,
    readinessTimeoutMs,
    reconnectDelayMs,
    staleAfterMs,
    onUnexpectedError(error) { unexpectedErrors.push(error); },
  });
  return {
    connection,
    sources,
    events,
    unexpectedErrors,
    setActiveSession(sessionId) { activeSession = sessionId; },
    setDemand(value) { demand = value; },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("a ready stream that closed without an error event is logged and replaced", async (t) => {
  const logs = captureLogs(t);
  const { connection, sources } = createHarness();
  const initial = connection.ensureConnected("session-a");
  sources[0].open();
  sources[0].message({ type: "connected" });
  await initial;

  sources[0].readyState = CLOSED;
  const reconnected = connection.ensureConnected("session-a");
  await nextTurn();
  assert.equal(sources.length, 2);
  sources[1].open();
  sources[1].message({ type: "connected" });
  await reconnected;
  connection.close();

  const [event] = logs.splice(0);
  assert.equal(event.context.source, "agent-events");
  assert.equal(event.context.session_id, "session-a");
  assert.equal(event.context.reason, "closed");
  assert.equal(event.error.name, "AgentEventConnectionError");
});

test("stream failures are logged with the session and reason the connection saw", async (t) => {
  const logs = captureLogs(t);

  const startup = createHarness();
  const ready = startup.connection.ensureConnected("session-a");
  startup.sources[0].open();
  startup.sources[0].message({ type: "startup_error", errorMessage: "broken config" });
  await assert.rejects(ready, (error) => error.status === "startup_error");

  const timedOut = createHarness({ readinessTimeoutMs: 10 });
  await assert.rejects(timedOut.connection.ensureConnected("session-a"), (error) => error.status === "ready_timeout");

  const dropped = createHarness();
  dropped.setDemand(true);
  dropped.connection.maintain("session-a");
  dropped.sources[0].error();
  await wait(10);
  dropped.connection.close();

  const events = logs.splice(0);
  assert.deepEqual(events.map((event) => event.context.reason), ["startup_error", "ready_timeout", "closed"]);
  assert.deepEqual(events.map((event) => event.context.session_id), ["session-a", "session-a", "session-a"]);
  assert.deepEqual(events.map((event) => event.context.source), ["agent-events", "agent-events", "agent-events"]);
  assert.equal(events[0].error.name, "AgentEventConnectionError");
  assert.equal(events[0].error.message, "broken config");
  assert.equal(events[1].error.message, "Timed out starting the agent session. Please try again.");
  assert.equal(events[2].error.message, "Failed to connect to the agent event stream. Please try again.");
});

test("a manual close, a session switch and a released page are not failures", async (t) => {
  const logs = captureLogs(t);

  const closed = createHarness();
  const abandoned = closed.connection.ensureConnected("session-a");
  closed.connection.close();
  await assert.rejects(abandoned, (error) => error.status === "closed");

  const switched = createHarness();
  const previous = switched.connection.ensureConnected("session-a");
  switched.setActiveSession("session-b");
  const next = switched.connection.ensureConnected("session-b");
  await assert.rejects(previous, (error) => error.status === "closed");
  switched.sources[1].open();
  switched.sources[1].message({ type: "connected" });
  await next;
  switched.connection.close();

  assert.deepEqual(logs.splice(0), []);
});

test("a source that cannot be created is logged as the connection's own failure", async (t) => {
  const logs = captureLogs(t);

  const { connection } = createHarness({
    createSource() {
      throw new Error("EventSource is not available");
    },
  });
  await assert.rejects(
    connection.ensureConnected("session-a"),
    (error) => error.status === "closed" && error.message === "EventSource is not available",
  );

  const [event] = logs.splice(0);
  assert.equal(event.context.source, "agent-events");
  assert.equal(event.context.session_id, "session-a");
  assert.equal(event.context.reason, "closed");
  assert.equal(event.error.name, "AgentEventConnectionError");
  assert.equal(event.error.message, "EventSource is not available");
});
