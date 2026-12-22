import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "goal-control-"));
Object.assign(process.env, { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", PI_WEB_DISABLE_MCP: "1" });
const pi = await import("@earendil-works/pi-coding-agent");
const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper, startRpcSession } = await jiti.import("../../lib/rpc-manager.ts");
const { createAgentSessionWithRuntimeStreamAuth } = await jiti.import("../agent-tracing/sdk-runtime.ts");
const channel = "pi-web.goal-control.v1";
const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
const settings = {
  defaultProvider: "fixture", defaultModel: "local", cacheWarming: "off", transport: "sse",
  retry: { enabled: false, provider: { maxRetries: 1 } }, compaction: { enabled: false, keepRecentTokens: 1 },
};
const requests = [];
const steps = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
  const step = steps.shift();
  if (step === 503) {
    res.writeHead(503, { "Content-Type": "application/json", "retry-after-ms": "5" });
    return res.end(JSON.stringify({ error: { message: "unavailable" } }));
  }
  if (step) await step();
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  const item = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [] };
  send({ type: "response.output_item.added", output_index: 0, item });
  item.content.push({ type: "output_text", text: "ok", annotations: [] });
  send({ type: "response.output_item.done", output_index: 0, item });
  send({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } });
  res.end();
});

test.before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-responses", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture",
    models: [{ id: "local", name: "Local", reasoning: false, input: ["text", "image"] }],
  } } }));
  await writeFile(join(root, "settings.json"), JSON.stringify(settings));
});
test.beforeEach(() => { requests.length = steps.length = 0; });
test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

async function setup(t, { extension, mcpHost, transport = "sse", connect = true } = {}) {
  const eventBus = pi.createEventBus();
  const controls = [];
  const services = await pi.createAgentSessionServices({
    cwd: root, agentDir: root, settingsManager: pi.SettingsManager.inMemory({ ...settings, transport }),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true, eventBus,
      extensionFactories: [(api) => {
        if (connect) api.on("session_start", (_, ctx) => {
          api.events.emit(channel, { sessionId: ctx.sessionManager.getSessionId(), accept: (c) => controls.push(c) });
        });
        extension?.(api, () => controls.at(-1));
      }],
    },
  });
  const { session } = await createAgentSessionWithRuntimeStreamAuth({ services, sessionManager: pi.SessionManager.inMemory(root),
    model: services.modelRuntime.getModel("fixture", "local"), tools: [] });
  const original = session.agent.streamFunction;
  const wrapper = new AgentSessionWrapper(session, { goalControlBus: eventBus, mcpHost });
  t.after(() => wrapper.shutdown());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  assert.equal(controls.length, connect ? 1 : 0);
  assert.equal(session.agent.transport, transport);
  return { session, wrapper, original, eventBus, controls, control: controls[0] };
}

function gate() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return { entered: entered.promise, release: release.resolve, wait: () => { entered.resolve(); return release.promise; } };
}

test("startRpcSession connects the registered /goal synchronously and does not count it as pending", async (t) => {
  await mkdir(join(root, "extensions"));
  await writeFile(join(root, "extensions/probe.js"), `export default function (pi) {
    pi.registerCommand("goal", { handler: async (_, ctx) => {
      let host;
      pi.events.emit(${JSON.stringify(channel)}, { sessionId: ctx.sessionManager.getSessionId(), accept(c) { host = c; } });
      ctx.ui.notify(JSON.stringify([host?.activeInput(), host?.hasChildren(), typeof host?.bindAttempts, typeof host?.stopAndRecall]));
    } });
  }`);
  const { session } = await startRpcSession(`__new__${randomUUID()}`, "", root);
  t.after(() => session.shutdown());
  const messages = [];
  session.onEvent((e) => { if (e.method === "notify") messages.push(e.message); });
  await session.send({ type: "prompt", message: "/goal check" });
  assert.ok(messages.includes(JSON.stringify([false, false, "function", "function"])), JSON.stringify(messages));
  assert.equal(requests.length, 0);
});

test("arrival, command overlap, MCP withdrawal and async input preflight stay visible", async (t) => {
  const command = gate(), input = gate(), mcp = gate();
  const observed = [];
  let first = true;
  const { wrapper, control } = await setup(t, {
    mcpHost: { dispose() {}, async prepareForPrompt(signal) {
      if (!first) return;
      first = false;
      signal.addEventListener("abort", mcp.release, { once: true });
      await mcp.wait();
    } },
    extension(api, get) {
      api.registerCommand("goal", { async handler() {
        observed.push(get().activeInput());
        await command.wait();
        observed.push(get().activeInput());
      } });
      api.on("input", async () => { await input.wait(); return { action: "handled" }; });
    },
  });
  const goal = wrapper.send({ type: "prompt", message: "/goal check" });
  await command.entered;
  const next = wrapper.send({ type: "prompt", message: "correction" });
  assert.equal(control.activeInput(), true);
  command.release();
  await goal;
  assert.deepEqual(observed, [false, true]);
  await mcp.entered;
  assert.equal(control.activeInput(), true);
  let stopped = false;
  control.subscribeStop(() => { stopped = true; });
  const abort = wrapper.send({ type: "abort" });
  assert.equal(stopped, true);
  await assert.rejects(next, { status: 409 });
  assert.equal(await abort, null);
  assert.equal(control.activeInput(), false);
  const slow = wrapper.send({ type: "prompt", message: "slow" });
  await input.entered;
  assert.equal(control.activeInput(), true);
  input.release();
  await slow;
  assert.equal(control.activeInput(), false);
  assert.equal(requests.length, 0);
});

test("a queued steer and follow-up block until native Stop, with no replay", async (t) => {
  const hold = gate();
  steps.push(hold.wait);
  const { wrapper, control, session } = await setup(t);
  assert.equal(typeof control.stopAndRecall, "function"); // The API is dormant until enter().
  await wrapper.send({ type: "prompt", message: "run" });
  await hold.entered;
  assert.equal(control.activeInput(), false);
  await wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  await wrapper.send({ type: "prompt", message: "after", streamingBehavior: "followUp" });
  assert.equal(control.activeInput(), true);
  const stopped = wrapper.send({ type: "abort" });
  hold.release();
  assert.deepEqual(await stopped, { steering: ["steer"], followUp: ["after"] });
  assert.equal(await wrapper.send({ type: "abort" }), null);
  assert.equal(control.activeInput(), false);
  await session.prompt("next");
  assert.equal(requests.length, 2);
  assert.deepEqual(session.messages.filter((m) => m.role === "user").map((m) => m.content[0].text), ["run", "next"]);
});

for (const automatic of [true, false]) {
  test(`Goal ${automatic ? "timeout" : "Stop"} returns both queues with attachments and no later model replay`, async t => {
    const hold = gate();
    steps.push(hold.wait);
    const { wrapper, control, session } = await setup(t);
    const leave = control.enter();
    await wrapper.send({ type: "prompt", message: "run" });
    await hold.entered;
    const images = [image, { ...image, data: "Ynll" }, { ...image, data: "bGFzdA==" }];
    for (const [i, text] of ["first", "second", "third"].entries()) {
      await wrapper.send({ type: "prompt", message: text, streamingBehavior: i < 2 ? "steer" : "followUp", images: [images[i]] });
    }
    const stopping = automatic ? control.stopAndRecall() : wrapper.send({ type: "abort" });
    hold.release();
    const response = await stopping;
    leave();
    assert.equal(session.pendingMessageCount, 0);
    assert.equal(control.activeInput(), true);
    const held = await wrapper.send({ type: "clear_queue" });
    if (!automatic) assert.deepEqual(response, held);
    assert.ok(held.goalReceipt);
    assert.deepEqual(held.steering, ["first", "second"]);
    assert.deepEqual(held.followUp, ["third"]);
    assert.deepEqual(held.images, images.map(({data,mimeType})=>({data,mimeType})));
    await wrapper.send({type:"goal_draft_ack",receipt:"stale"});
    assert.deepEqual(await wrapper.send({type:"clear_queue"}),held);
    await wrapper.send({type:"goal_draft_ack",receipt:held.goalReceipt});
    assert.equal(control.activeInput(), false);
    assert.deepEqual(await wrapper.send({type:"clear_queue"}),{steering:[],followUp:[]});
    await session.prompt("fresh");
    assert.deepEqual(session.messages.filter(m=>m.role==="user").map(m=>m.content[0].text),["run","fresh"]);
    assert.equal(requests.length,2);
  });
}

test("a late admitted draft cannot replace a receipt or disappear during a second Stop", async t => {
  const { wrapper, control, session } = await setup(t);
  const leave = control.enter();
  await session.steer("first");
  const first = await wrapper.send({ type: "clear_queue" });
  assert.equal(wrapper.hasGoalDraft(), true);
  for (const type of ["fork", "clone", "reload"]) await assert.rejects(wrapper.send({ type }), { status: 409 });
  // Simulate the SDK call that was admitted before a slow input hook completed.
  await session.followUp("delayed", [image]);
  assert.equal(session.pendingMessageCount, 0);
  assert.deepEqual(await wrapper.send({ type: "abort" }), first);
  leave();
  await wrapper.send({ type: "goal_draft_ack", receipt: first.goalReceipt });
  const delayed = await wrapper.send({ type: "clear_queue" });
  assert.notEqual(delayed.goalReceipt, first.goalReceipt);
  assert.deepEqual(delayed.followUp, ["delayed"]);
  assert.deepEqual(delayed.images, [{ data: image.data, mimeType: image.mimeType }]);
  await wrapper.send({ type: "goal_draft_ack", receipt: first.goalReceipt });
  assert.equal(wrapper.hasGoalDraft(), true);
  await wrapper.send({ type: "goal_draft_ack", receipt: delayed.goalReceipt });
  assert.equal(wrapper.hasGoalDraft(), false);
  assert.equal(requests.length, 0);
});

for (const recall of [true, false]) {
  test(`parked input stays visible through ${recall ? "native recall with attachment" : "delivery preflight"}`, async (t) => {
    const compact = gate(), input = gate();
    const { wrapper, control, session } = await setup(t, { extension(api) {
      api.on("session_before_compact", async (event) => {
        await compact.wait();
        return { compaction: { summary: "fixture", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 10 } };
      });
      api.on("input", async (event) => {
        if (event.text === "draft") { await input.wait(); return { action: "handled" }; }
        return { action: "continue" };
      });
    } });
    await session.prompt("first");
    await session.prompt("second");
    const operation = wrapper.send({ type: "compact" });
    await compact.entered;
    assert.deepEqual(await wrapper.send({ type: "prompt", message: "draft", images: [image] }), { queued: true });
    assert.equal(control.activeInput(), true);
    if (recall) {
      assert.deepEqual(await wrapper.send({ type: "clear_queue" }), {
        steering: ["draft"], followUp: [], images: [{ data: image.data, mimeType: image.mimeType }],
      });
      assert.deepEqual(await wrapper.send({ type: "clear_queue" }), { steering: [], followUp: [] });
      assert.equal(control.activeInput(), false);
    }
    compact.release();
    await operation;
    if (!recall) {
      await input.entered;
      assert.equal(control.activeInput(), true);
      input.release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(control.activeInput(), false);
    }
    assert.equal(requests.length, 2);
  });
}

test("child work and uncollected parent reports belong to this session and this run", async (t) => {
  const { wrapper, control } = await setup(t);
  const other = await setup(t);
  assert.equal(control.hasChildren(), false);
  const child = { sessionId: randomUUID(), parentSessionId: wrapper.sessionId, completedAt: "new" };
  globalThis.__piSubagentRuns.set(child.sessionId, { run: child });
  assert.equal(control.hasChildren(), true);
  assert.equal(other.control.hasChildren(), false);
  assert.equal(other.control.childCount(), 0);
  const nested = { sessionId: randomUUID(), parentSessionId: child.sessionId };
  globalThis.__piSubagentRuns.set(nested.sessionId, { run: nested });
  assert.equal(control.childCount(), 2);
  globalThis.__piSubagentRuns.delete(nested.sessionId);
  globalThis.__piSubagentRuns.delete(child.sessionId);
  globalThis.__piSubagentParentNotifications.add(child);
  globalThis.__piSubagentConsumedResults.set(child.sessionId, "old");
  assert.equal(control.hasChildren(), true);
  assert.equal(control.childCount(), 1);
  globalThis.__piSubagentConsumedResults.set(child.sessionId, "new");
  assert.equal(control.hasChildren(), false);
  assert.equal(control.childCount(), 0);
  globalThis.__piSubagentParentNotifications.delete(child);
  globalThis.__piSubagentConsumedResults.delete(child.sessionId);
});

const view = {
  id: "goal-1", revision: 1, objective: "test", status: "active", reason: "", progress: "", result: "",
  elapsedMs: 234, items: [{ id: "a", title: "test", done: false, percent: null }],
  percent: 0, inputTokens: null, outputTokens: 2, children: 0,
};

function watchPanel(wrapper) {
  const events = [];
  const off = wrapper.onEvent(event => { if (event.type === "goal_panel") events.push(event); });
  return { off, events, get last() { return events.at(-1); } };
}

function action({ binding, goal: { id, revision } }, verb = "pause") {
  return { type: "goal_action", binding, id, revision, verb };
}

test("a live provider publishes only display data over SSE, rereads on reconnect and never renews the lease", async (t) => {
  const { createAgentEventStream } = await jiti.import("../../lib/agent-event-stream.ts");
  let api;
  const { wrapper, control } = await setup(t, { extension(pi) { api = pi; } });
  let value = { ...view, private: "secret", items: [{ ...view.items[0], evidence: "secret" }] };
  const feed = watchPanel(wrapper);
  assert.equal(feed.last, undefined);
  const idle = wrapper.getDebugSnapshot().idle;
  const remove = control.registerPanel({ read: () => value, async action() {} });
  await Promise.resolve();
  assert.deepEqual(feed.last.goal, view);
  feed.off();
  async function connect() {
    const stream = createAgentEventStream(new Request("http://localhost/events"), wrapper.sessionId, Promise.resolve(wrapper));
    const reader = stream.getReader();
    try {
      for (let i = 0; i < 10; i++) {
        const text = new TextDecoder().decode((await reader.read()).value);
        if (!text.startsWith("data: ")) continue;
        const event = JSON.parse(text.slice(6));
        if (event.type === "goal_panel") return event;
      }
      assert.fail("no replay");
    } finally { await reader.cancel(); }
  }
  assert.deepEqual(await connect(), feed.last);
  value = { ...view, status: "paused", revision: 2 };
  assert.deepEqual((await connect()).goal, value);
  assert.deepEqual(wrapper.getDebugSnapshot().idle, idle);
  const live = watchPanel(wrapper);
  value = { ...view, revision: 3 };
  api.appendEntry("fixture", {});
  await Promise.resolve();
  assert.deepEqual(live.last.goal, value);
  remove();
  assert.equal(live.last.goal, null);
  assert.equal(requests.length, 0);
});

test("only a current, valid Goal view authorizes one of the four typed actions", async (t) => {
  const { wrapper, control } = await setup(t);
  const other = await setup(t);
  const calls = [];
  let value = view;
  const provider = { read() { if (value instanceof Error) throw value; return value; }, async action(...args) { calls.push(args); } };
  assert.throws(() => control.registerPanel({}));
  const remove = control.registerPanel(provider);
  const feed = watchPanel(wrapper);
  const command = action(feed.last);
  await assert.rejects(other.wrapper.send(command), { status: 409 });
  other.control.registerPanel(provider);
  await assert.rejects(other.wrapper.send(command), { status: 409 });
  for (const patch of [{ verb: "start" }, { verb: "__proto__" }, { id: "" }, { id: [] }, { revision: -1 },
    { revision: 1.5 }, { revision: "1" }, { revision: 2 ** 53 }, { binding: null }, { objective: "extra" },
    { verb: "update" }, { verb: "update", objective: "  " }, { verb: "update", objective: "x".repeat(4001) },
    { verb: "update", objective: {} }, { toolNames: [] }, { sessionId: other.wrapper.sessionId }]) {
    await assert.rejects(wrapper.send({ ...command, ...patch }), { status: 400 });
  }
  for (value of [null, new Error("secret"), { ...view, status: "other" }, { ...view, percent: NaN },
    { ...view, elapsedMs: -1 }, { ...view, items: [null] }, { ...view, children: 1.2 }, { ...view, inputTokens: Infinity }]) {
    await assert.rejects(wrapper.send(command), { status: 409 });
    assert.equal(feed.last.goal, null);
  }
  value = { ...view, revision: 2 };
  await assert.rejects(wrapper.send(command), { status: 409 });
  await assert.rejects(wrapper.send({ ...command, id: "other", revision: 2 }), { status: 409 });
  assert.deepEqual(calls, []);
  for (const verb of ["pause", "resume", "clear", "update"]) {
    const objective = verb === "update" ? "/other --flag\nsecond line" : undefined;
    await wrapper.send({ ...action(feed.last, verb), objective });
    assert.deepEqual(calls.at(-1), [verb, view.id, 2, objective]);
  }
  const old = action(feed.last);
  remove();
  control.registerPanel(provider);
  remove();
  await assert.rejects(wrapper.send(old), { status: 409 });
  assert.deepEqual(feed.last.goal, value);
  assert.equal(calls.length, 4);
  assert.equal(requests.length, 0);
});

test("agent POST dispatches against the live registration only, never recreating a reaped wrapper", async t => {
  const routes = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
  const { POST } = await routes.import("../../app/api/agent/[id]/route.ts");
  const { getRpcSession } = await routes.import("../../lib/rpc-manager.ts");
  await mkdir(join(root, "extensions"), { recursive: true });
  const fixture = join(root, "extensions/panel.js");
  await writeFile(fixture, `export default function (pi) {
    pi.on("session_start", (_, ctx) => {
      pi.events.emit(${JSON.stringify(channel)}, { sessionId: ctx.sessionManager.getSessionId(), accept(control) {
        let goal = ${JSON.stringify(view)};
        control.registerPanel({ read: () => goal, async action(verb) {
          if (verb !== "pause") throw new Error("private extension failure");
          goal = { ...goal, status: "paused", revision: 2 };
        } });
      } });
    });
  }`);
  t.after(() => rm(fixture));
  const saved = pi.SessionManager.create(root);
  saved.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
  const { session } = await startRpcSession(saved.getSessionId(), saved.getSessionFile(), root);
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  const id = session.sessionId;
  const post = body => POST(new Request(`http://localhost/api/agent/${id}`, {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }), { params: Promise.resolve({ id }) });
  const feed = watchPanel(session);
  const command = action(feed.last);
  assert.equal((await post({ ...command, verb: "unknown" })).status, 400);
  assert.equal((await post(command)).status, 200);
  assert.equal(feed.last.goal.status, "paused");
  assert.equal((await post(command)).status, 409);
  const rejected = await post(action(feed.last, "resume"));
  assert.equal(rejected.status, 409);
  assert.doesNotMatch(await rejected.text(), /private extension failure/);
  await session.shutdown();
  assert.equal(getRpcSession(id), undefined);
  assert.equal((await post(command)).status, 409);
  assert.equal(getRpcSession(id), undefined);
  const chat = await startRpcSession(id, saved.getSessionFile(), root, { toolNames: [] });
  t.after(() => chat.session.shutdown());
  assert.equal(watchPanel(chat.session).last, undefined);
  assert.equal((await post(command)).status, 409);
});

test("resume respects pending input and outstanding draft receipts", async t => {
  const { wrapper, control, session } = await setup(t);
  let calls = 0;
  control.registerPanel({ read: () => view, async action() { calls++; } });
  const command = action(watchPanel(wrapper).last, "resume");
  const leave = control.enter();
  await session.steer("queued");
  await assert.rejects(wrapper.send(command), { status: 409 });
  const draft = await wrapper.send({ type: "clear_queue" });
  leave();
  await assert.rejects(wrapper.send({ ...command, verb: "clear" }), { status: 409 });
  assert.equal(calls, 0);
  await wrapper.send({ type: "goal_draft_ack", receipt: draft.goalReceipt });
  await wrapper.send(command);
  assert.equal(calls, 1);
});

test("live Pause bypasses prompt queuing, overlapping actions and navigation cannot cross the pending call", async (t) => {
  const hold = gate(), pending = gate();
  steps.push(hold.wait);
  const { wrapper, control } = await setup(t);
  const feed = watchPanel(wrapper);
  const calls = [];
  control.registerPanel({ read: () => view, async action(verb) { calls.push(verb); await pending.wait(); } });
  await Promise.resolve();
  const command = action(feed.last);
  await wrapper.send({ type: "prompt", message: "run" });
  await hold.entered;
  try {
    const pause = wrapper.send(command);
    await pending.entered;
    assert.equal(wrapper.isStreaming, true);
    assert.equal(control.activeInput(), false);
    await assert.rejects(wrapper.send(command), { status: 409 });
    await assert.rejects(wrapper.send({ type: "navigate_tree", targetId: "other" }), { status: 409 });
    pending.release();
    await pause;
    assert.deepEqual(calls, ["pause"]);
    assert.equal(requests.length, 1);
  } finally {
    pending.release();
    hold.release();
    await wrapper.inner.agent.waitForIdle();
  }
});

test("tree moves, reload and shutdown invalidate an identical id and revision", async (t) => {
  const { wrapper, session, control, controls } = await setup(t);
  const manager = session.sessionManager;
  const targetId = manager.appendCustomEntry("start", {});
  manager.appendCustomEntry("tail", {});
  const calls = [];
  const provider = { read: () => view, async action(verb) { calls.push(verb); } };
  const off = control.registerPanel(provider);
  const feed = watchPanel(wrapper);
  const old = action(feed.last);
  await wrapper.send({ type: "navigate_tree", targetId });
  assert.equal(manager.getLeafId(), targetId);
  assert.notEqual(feed.last.binding, old.binding);
  await assert.rejects(wrapper.send(old), { status: 409 });
  const moved = action(feed.last);
  await wrapper.send({ type: "reload" });
  assert.equal(feed.last.goal, null);
  assert.throws(() => control.registerPanel(provider));
  controls.at(-1).registerPanel(provider);
  off();
  await assert.rejects(wrapper.send(moved), { status: 409 });
  await wrapper.send(action(feed.last));
  assert.deepEqual(calls, ["pause"]);
  await wrapper.shutdown();
  assert.throws(() => controls.at(-1).registerPanel(provider));
  assert.equal(feed.last.goal, null);
});

test("Stop, reload and shutdown are synchronous, scoped, and stale controls cannot reattach", async (t) => {
  const { wrapper, control, controls, eventBus } = await setup(t);
  const other = await setup(t);
  const seen = [];
  eventBus.emit(channel, { sessionId: other.wrapper.sessionId, accept: () => seen.push("wrong") });
  other.control.subscribeStop(() => seen.push("other"));
  const off = control.subscribeStop(() => seen.push("unsubscribed"));
  off(); off();
  control.subscribeStop(() => { throw Error("plugin error"); });
  control.subscribeStop(() => seen.push("stop"));
  const abort = wrapper.send({ type: "abort" });
  assert.deepEqual(seen, ["stop"]);
  await abort;
  const bind = control.bindAttempts;
  bind(() => true);
  const previous = wrapper.inner.agent.streamFunction;
  await wrapper.send({ type: "reload" });
  assert.deepEqual(seen, ["stop", "stop"]);
  assert.equal(controls.length, 2);
  assert.equal(control.activeInput(), true);
  assert.throws(() => bind(() => true));
  controls[1].bindAttempts(() => true);
  assert.throws(() => previous(wrapper.inner.model, { messages: [] }), { name: "AbortError" });
  controls[1].subscribeStop(() => seen.push("close"));
  const shutdown = wrapper.shutdown();
  assert.deepEqual(seen, ["stop", "stop", "close"]);
  eventBus.emit(channel, { sessionId: wrapper.sessionId, accept: () => seen.push("late") });
  await shutdown;
  assert.deepEqual(seen, ["stop", "stop", "close"]);
  other.wrapper.destroy();
  assert.equal(seen.at(-1), "other");
});

test("real Responses SSE checks each 503 retry, denies before dispatch and leaves other sessions alone", async (t) => {
  const { session, control } = await setup(t);
  const other = await setup(t, { connect: false });
  const original = session.agent.streamFunction, fetchBefore = globalThis.fetch;
  let permits = 0;
  const release = control.bindAttempts(() => { permits++; return true; });
  assert.equal(control.bindAttempts, undefined);
  steps.push(503);
  await session.prompt("retry");
  assert.equal(permits, 2);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ body, url }) => body.stream === true && url === "/v1/responses"));
  assert.equal(session.messages.at(-1).stopReason, "stop");
  await other.session.prompt("independent");
  assert.equal(permits, 2);
  release();
  assert.equal(session.agent.streamFunction, original);
  const next = control.bindAttempts(() => ++permits === 3);
  release();
  steps.push(503);
  await session.prompt("deny retry");
  assert.equal(permits, 4);
  assert.equal(requests.length, 4);
  assert.ok(["error", "aborted"].includes(session.messages.at(-1).stopReason));
  next();
  assert.equal(globalThis.fetch, fetchBefore);
});

test("old streams and in-flight fetch closures cannot spend the next binding's permit", async (t) => {
  const { session, wrapper, control, original } = await setup(t);
  const { agent, model, sessionId } = session;
  const permits = [];
  const unbind = control.bindAttempts(() => { permits.push(1); return true; });
  const old = agent.streamFunction;
  const hold = gate();
  const options = { transport: "sse", sessionId, onPayload: async () => { await hold.wait(); } };
  const pending = await old(model, { messages: [] }, options);
  await hold.entered;
  unbind();
  control.bindAttempts(() => { permits.push(2); return true; });
  hold.release();
  assert.ok(["error", "aborted"].includes((await pending.result()).stopReason));
  assert.throws(() => old(model, { messages: [] }, options), { name: "AbortError" });
  assert.deepEqual(permits, []);
  assert.equal(requests.length, 0);
  const bound = agent.streamFunction;
  const abort = wrapper.send({ type: "abort" });
  assert.equal(agent.streamFunction, original);
  assert.throws(() => bound(model, { messages: [] }, options), { name: "AbortError" });
  await abort;
  control.bindAttempts(() => true);
  await wrapper.shutdown();
  assert.equal(agent.streamFunction, original);
});

test("unverified transports and replaced streams receive no binding and cleanup respects ownership", async (t) => {
  for (const transport of ["auto", "websocket"]) {
    const { control } = await setup(t, { transport });
    assert.equal(control.bindAttempts, undefined);
  }
  const { session, control } = await setup(t);
  const replacement = () => { throw Error("not called"); };
  const release = control.bindAttempts(() => true);
  session.agent.streamFunction = replacement;
  release();
  assert.equal(session.agent.streamFunction, replacement);
  assert.equal(control.bindAttempts, undefined);
});
