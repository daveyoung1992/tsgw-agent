import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, createCodemodeExtension, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createWakeupHost } = await jiti.import("./host.ts");
const { createWakeupExtension, WAKEUP_TOOL_NAMES } = await jiti.import("./extension.ts");
const { WAKEUP_META_TYPE, WAKEUP_NOTIFICATION_TYPE } = await jiti.import("./history.ts");
const { createSessionOwnerAccess } = await jiti.import("./session-owner.ts");
const { AgentSessionWrapper, startRpcSession, getRpcSession, getRpcStartingSessionIds } = await jiti.import("../../lib/rpc-manager.ts");
const answer = (text = "done") => fauxAssistantMessage([fauxText(text)]);
const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const callWakeup = (name, args) => call("codemode", { code: `return await tools.${name}(${JSON.stringify(args)});` });
const textOf = (message) => message.content.map((block) => block.text ?? "").join("");
const notifications = (manager) => manager.getEntries().filter((entry) =>
  entry.type === "custom_message" && entry.customType === WAKEUP_NOTIFICATION_TYPE);
const records = (manager) => manager.getEntries().filter((entry) =>
  entry.type === "custom" && entry.customType === WAKEUP_META_TYPE);

async function eventually(check) {
  const end = Date.now() + 5_000;
  do {
    if (await check()) return;
    await delay(10);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for SDK wakeup state");
}

// Only the host registry/reopen/MCP boundary is substituted. Every transcript, tool
// dispatch, follow-up queue and model turn below uses the real SDK and a local faux provider.
async function withFixture(check) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-wakeup-sdk-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const registry = new Map(), targets = new Map(), wrappers = new Set(), runtimes = new Set(), releases = [];
  const reopened = [];
  let runtime;
  const access = {
    getSession: (id) => registry.get(id),
    resolvePath: async (id) => targets.get(id)?.file ?? null,
    withSessionOwner: createSessionOwnerAccess((id) => registry.get(id), () => null),
    async reopenSession(id, file) {
      reopened.push(id);
      assert.equal(file, targets.get(id).file);
      assert.ok(existsSync(file), "reopen must never let SessionManager create a replacement session");
      const manager = SessionManager.open(file);
      assert.equal(manager.getSessionId(), id);
      return open(targets.get(id), manager);
    },
  };
  const restart = () => {
    runtime?.dispose();
    runtime = createWakeupHost(access);
    runtimes.add(runtime);
    return runtime;
  };
  const open = async (target, manager = target.manager, extensionFactories = []) => {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(target.faux.provider);
    const services = await createAgentSessionServices({
      cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory({ defaultTools: ["+codemode"] }),
      resourceLoaderOptions: {
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [{ name: "codemode", factory: createCodemodeExtension({ models: false }) }, createWakeupExtension(runtime), ...extensionFactories],
      },
    });
    const { session: inner } = await createAgentSessionFromServices({ services, sessionManager: manager, model: target.faux.getModel("faux-model") });
    const wrapper = new AgentSessionWrapper(inner, { mcpHost: target.mcpHost });
    wrappers.add(wrapper);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    target.wrapper = wrapper;
    registry.set(target.id, wrapper);
    return wrapper;
  };
  const create = async ({ live = true, forkOf, extensions = [], mcpHost } = {}) => {
    const manager = forkOf ? SessionManager.forkFrom(forkOf.file, dir, join(dir, "sessions"))
      : SessionManager.create(dir, join(dir, "sessions"));
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Isolated SDK fixture" }], timestamp: Date.now() });
    const target = { manager, file: manager.getSessionFile(), id: manager.getSessionId(), mcpHost,
      faux: fauxProvider({ models: [{ id: "faux-model" }] }) };
    assert.ok(existsSync(target.file));
    targets.set(target.id, target);
    if (live) await open(target, manager, extensions);
    return target;
  };
  const hold = () => {
    let release;
    const gate = { entered: false, promise: new Promise((resolve) => { release = resolve; }) };
    gate.release = release;
    gate.response = async () => { gate.entered = true; await gate.promise; return answer("released"); };
    releases.push(release);
    return gate;
  };
  try {
    restart();
    await check({ create, hold, restart, access, dir, registry, reopened, get runtime() { return runtime; } });
  } finally {
    for (const item of runtimes) item.dispose();
    for (const release of releases) release();
    await Promise.all([...wrappers].map((wrapper) => wrapper.inner.abort()));
    await Promise.all([...wrappers].map((wrapper) => wrapper.shutdown()));
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
}

async function invoke(target, name, args) {
  target.faux.setResponses([callWakeup(name, args), answer()]);
  await target.wrapper.inner.prompt(`Call ${name}`);
  const result = target.wrapper.inner.agent.state.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
  assert.equal(result?.isError, false, result && textOf(result));
  return JSON.parse(textOf(result).split("Output:\n")[1]);
}

test("all wakeup tools default to codemode, refuse direct calls and retain structured nested results", { timeout: 20_000 }, async () => {
  const outcomes = [];
  let runtime;
  const script = (pi) => pi.registerTool({
    name: "script", label: "script", description: "Exercise nested tool dispatch", parameters: Type.Object({}),
    async execute(_id, _args, _signal, _update, ctx) {
      const run = async (name, args) => {
        const outcome = await ctx.executeTool(name, args);
        outcomes.push({ name, ...outcome });
        return outcome.result.structuredContent;
      };
      const timer = await run("schedule_wakeup", { after_seconds: 60, message: "nested reminder" });
      const pending = await run("query_wakeups", { session_id: timer.targetSessionId, armed: true });
      const cancelled = await run("cancel_wakeup", { wakeup_id: timer.wakeupId });
      const history = await runtime.history(timer.targetSessionId);
      const queried = await run("query_wakeups", { session_id: timer.targetSessionId, wakeup_id: timer.wakeupId, armed: false });
      assert.deepEqual(pending.items.map(item => item.wakeupId), [timer.wakeupId]);
      assert.equal(pending.items[0].armed, true);
      assert.deepEqual(cancelled, timer);
      assert.equal(history[0].status, "cancelled");
      assert.deepEqual(history[0].events.map((event) => event.event), ["created", "cancelled"]);
      assert.deepEqual(queried.items, []);
      const rejected = await ctx.executeTool("close_wakeup", { wakeup_id: timer.wakeupId, reason: "already cancelled" });
      assert.equal(rejected.isError, true);
      assert.equal(rejected.result.structuredContent.code, "wakeup_not_found");
      const uncertain = await runtime.schedule(ctx.sessionManager.getSessionId(), { after_seconds: 0.001, message: "investigate before closing" });
      await eventually(async () => (await runtime.query({ wakeup_id: uncertain.wakeupId })).items[0]?.status === "submitted");
      runtime.observe({ type: "uncertain", wakeupId: uncertain.wakeupId, at: new Date().toISOString(), reason: "fixture lost observation" });
      const closed = await run("close_wakeup", { wakeup_id: uncertain.wakeupId, reason: "Verified target; no further work needed" });
      assert.equal(closed.status, "closed");
      assert.equal(closed.closeReason, "Verified target; no further work needed");
      assert.deepEqual((await run("query_wakeups", { wakeup_id: uncertain.wakeupId })).items, []);
      assert.equal((await run("clear_wakeup", { wakeup_id: uncertain.wakeupId })).code, "wakeup_not_found");
      assert.equal((await run("clear_wakeup", { wakeup_id: timer.wakeupId })).code, "wakeup_not_found");
      return { content: [{ type: "text", text: "script done" }], details: undefined };
    },
  });
  await withFixture(async (f) => {
    runtime = f.runtime;
    const source = await f.create({ extensions: [script] });
    const session = source.wrapper.inner;
    for (const name of WAKEUP_TOOL_NAMES) {
      assert.equal(session.getActiveToolNames().includes(name), false, name);
      assert.ok(session.getCallableToolNames().includes(name), name);
      assert.equal(session.getAllTools().find((tool) => tool.name === name).exposure, "codemode", name);
    }
    assert.deepEqual(WAKEUP_TOOL_NAMES, ["schedule_wakeup", "query_wakeups", "cancel_wakeup", "close_wakeup", "clear_wakeup"]);
    const removed = ["list_wakeups", "list_session_wakeups"];
    for (const name of removed) {
      assert.equal(session.getAllTools().some(tool => tool.name === name), false, name);
      assert.equal(session.getCallableToolNames().includes(name), false, name);
    }
    const args = [{ after_seconds: 60, message: "must not schedule" }, {}, { wakeup_id: "missing" }, { wakeup_id: "missing", reason: "verified" }, { wakeup_id: "missing" }];
    source.faux.setResponses([
      fauxAssistantMessage(WAKEUP_TOOL_NAMES.map((name, i) => fauxToolCall(name, args[i])), { stopReason: "toolUse" }), answer(),
    ]);
    await session.prompt("Try unavailable direct calls");
    const refused = session.agent.state.messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(refused.map((message) => message.toolName), [...WAKEUP_TOOL_NAMES]);
    for (const message of refused) assert.equal(message.isError, true, message.toolName);
    assert.deepEqual(f.runtime.list(), []);
    assert.equal(records(source.manager).length, 0);
    const timer = await invoke(source, "schedule_wakeup", { after_seconds: 60, message: "self reminder" });
    assert.match(timer.wakeupId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(timer.sourceSessionId, source.id);
    assert.equal(timer.targetSessionId, source.id);
    assert.ok(Date.now() < Date.parse(timer.scheduledAt), "the model finished before the timer was due");
    assert.equal(records(source.manager)[0].data.event, "created");
    assert.deepEqual((await invoke(source, "query_wakeups", { armed: true })).items.map(item => item.wakeupId), [timer.wakeupId]);
    assert.equal((await f.runtime.history(source.id))[0].active, true);
    assert.equal((await invoke(source, "query_wakeups", { wakeup_id: timer.wakeupId })).items[0].wakeupId, timer.wakeupId);
    assert.deepEqual(await invoke(source, "cancel_wakeup", { wakeup_id: timer.wakeupId }), timer);
    let declared;
    source.faux.setResponses([(context) => {
      declared = getCurrentTools(context.messages);
      return call("script", {});
    }, answer()]);
    await session.prompt("Exercise all nested calls");
    const declaredNames = declared.map((tool) => tool.name);
    for (const name of WAKEUP_TOOL_NAMES) assert.equal(declaredNames.includes(name), false, name);
    const codemode = declared.find((tool) => tool.name === "codemode");
    assert.ok(codemode?.description.includes("api("), "codemode advertises tool discovery");
    assert.deepEqual(outcomes.map((item) => item.name), ["schedule_wakeup", "query_wakeups", "cancel_wakeup", "query_wakeups", "close_wakeup", "query_wakeups", "clear_wakeup", "clear_wakeup"]);
    for (const item of outcomes) {
      assert.equal(item.isError, item.name === "clear_wakeup", item.name);
      assert.deepEqual(item.result.structuredContent, item.result.details);
      assert.deepEqual(JSON.parse(textOf(item.result)), item.result.structuredContent);
    }
    source.faux.setResponses([call("codemode", { code: `
      const rows = [];
      for (const name of ${JSON.stringify(removed)}) {
        let rejected = false;
        try { await tools[name]({ session_id: ${JSON.stringify(source.id)} }); } catch { rejected = true; }
        rows.push({ name, listed: ALL_TOOLS.some(tool => tool.name === name),
          found: (await searchTools(name)).some(tool => tool.name === name),
          described: (await describeTool(name)) !== undefined, rejected });
      }
      return { declarations: await api(...${JSON.stringify(WAKEUP_TOOL_NAMES)}), rows };
    ` }), answer()]);
    await session.prompt("Discover supported wakeup tools and verify removed ones are unavailable");
    const discovery = session.agent.state.messages.findLast(message => message.role === "toolResult" && message.toolName === "codemode");
    assert.equal(discovery.isError, false, textOf(discovery));
    const { declarations, rows } = JSON.parse(textOf(discovery).split("Output:\n")[1]);
    for (const name of WAKEUP_TOOL_NAMES) assert.ok(declarations.includes(name), name);
    assert.ok(declarations.includes("do not sleep or poll"), "schedule guidance must reach codemode");
    assert.deepEqual(rows, removed.map(name => ({ name, listed: false, found: false, described: false, rejected: true })));
    assert.deepEqual(f.runtime.list(), []);
    // The delayed follow-up was accepted while the script ran, then consumed after it returned.
    assert.equal(notifications(source.manager).length, 1);
  });
});

test("status queries are global by default and session filtering is explicit", { timeout: 20_000 }, async () => {
  await withFixture(async f => {
    const source = await f.create(), other = await f.create();
    const own = await f.runtime.schedule(source.id, { after_seconds: 60, message: "own reminder" });
    const unrelated = await f.runtime.schedule(other.id, { after_seconds: 60, message: "other reminder" });
    for (const query of [{}, { status: "pending" }]) {
      const global = await invoke(source, "query_wakeups", query);
      assert.deepEqual(new Set(global.items.map(item => item.wakeupId)), new Set([own.wakeupId, unrelated.wakeupId]));
    }
    const filtered = await invoke(source, "query_wakeups", { session_id: source.id });
    assert.deepEqual(filtered.items.map(item => item.wakeupId), [own.wakeupId]);
  });
});

test("model-scheduled self wakeup follows the current turn and keeps metadata on the live branch", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const source = await f.create();
    const first = f.hold(), second = f.hold();
    source.faux.setResponses([
      callWakeup("schedule_wakeup", { after_seconds: 0.05, message: "continue my own task later" }),
      first.response, second.response,
    ]);
    const running = source.wrapper.inner.prompt("Schedule a self wakeup, then finish this turn");
    await eventually(() => first.entered);
    await eventually(async () => (await f.runtime.history(source.id))[0]?.status === "submitted");
    assert.equal(second.entered, false);
    assert.equal(source.faux.state.callCount, 2, "the wakeup must not interrupt the current answer");
    first.release();
    await eventually(() => second.entered);
    assert.equal(notifications(source.manager)[0].details.targetSessionId, source.id);
    second.release();
    await running;
    const branchIds = new Set(source.manager.getBranch().map((entry) => entry.id));
    for (const entry of [...records(source.manager), ...notifications(source.manager)]) {
      assert.ok(branchIds.has(entry.id), "timer metadata and notification must not become a dead branch");
    }
    assert.deepEqual(records(source.manager).map((entry) => entry.data.event), ["created", "submitted"]);
    assert.deepEqual(f.runtime.list(), []);
  });
});

test("busy target queues a followUp without interruption; submitted is acceptance, not task completion", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const source = await f.create(), target = await f.create();
    const first = f.hold(), second = f.hold();
    const requests = [];
    target.manager.appendCustomEntry(WAKEUP_META_TYPE, { privateMarker: "NOT_MODEL_CONTEXT" });
    target.faux.setResponses([(context) => { requests.push(context); return first.response(); },
      (context) => { requests.push(context); return second.response(); }]);
    const running = target.wrapper.inner.prompt("Finish this work before handling follow-ups");
    await eventually(() => first.entered);
    const timer = await invoke(source, "schedule_wakeup", { session_id: target.id, after_seconds: 0.05, message: "cross-session handoff" });
    await eventually(async () => (await f.runtime.history(target.id))[0]?.status === "submitted");
    assert.equal(first.entered, true);
    assert.equal(second.entered, false, "followUp must not steer or interrupt the busy turn");
    assert.equal(target.faux.state.callCount, 1);
    assert.equal(target.wrapper.inner.isStreaming, true);
    assert.equal(notifications(target.manager).length, 0, "queue acceptance is not delivery to the transcript yet");
    assert.equal(records(source.manager).length, 0, "cross-session metadata belongs only to the target");
    assert.equal(records(target.manager).find((entry) => entry.data.event === "created").data.sourceSessionId, source.id);
    first.release();
    await eventually(() => second.entered);
    const notification = notifications(target.manager)[0];
    assert.equal(notification.customType, WAKEUP_NOTIFICATION_TYPE);
    assert.equal(notification.details.wakeupId, timer.wakeupId);
    assert.equal(notification.details.sourceSessionId, source.id);
    assert.equal(notification.display, true);
    assert.match(notification.content, /cross-session handoff/);
    assert.match(notification.content, /not a new message from the user/);
    assert.equal((await f.runtime.history(target.id))[0].status, "submitted");
    assert.equal(target.wrapper.inner.isStreaming, true, "submitted cannot mean the gated model task completed");
    assert.ok(!JSON.stringify(requests).includes("NOT_MODEL_CONTEXT"), "custom metadata must never enter model requests");
    assert.ok(!JSON.stringify(requests).includes(WAKEUP_META_TYPE));
    assert.ok(JSON.stringify(requests[1]).includes("cross-session handoff"), "custom_message is model-visible");
    second.release();
    await running;
    assert.equal(target.wrapper.inner.agent.state.messages.filter((message) => message.role === "assistant").every((message) => message.stopReason !== "aborted"), true);
    assert.equal(f.reopened.length, 0);
  });
});

test("idle and closed ordinary forks receive custom_message; subagent metadata refuses scheduling and reopen", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const source = await f.create();
    for (const closed of [false, true]) {
      const target = await f.create({ forkOf: source });
      assert.equal(target.manager.getHeader().parentSession, source.file);
      if (closed) {
        await target.wrapper.shutdown();
        f.registry.delete(target.id);
      }
      const gate = f.hold();
      target.faux.setResponses([gate.response]);
      const when = closed ? { at: new Date(Date.now() + 40).toISOString() } : { after_seconds: 0.03 };
      const timer = await f.runtime.schedule(source.id, { session_id: target.id, ...when, message: "wake the ordinary fork" });
      await eventually(async () => gate.entered && (await f.runtime.history(target.id))[0]?.status === "submitted");
      const manager = target.wrapper.inner.sessionManager;
      assert.equal(notifications(manager)[0].details.wakeupId, timer.wakeupId);
      assert.equal(target.wrapper.inner.isStreaming, true, "idle admission must not wait for model completion");
      assert.equal(f.reopened.includes(target.id), closed);
      gate.release();
      await eventually(() => !target.wrapper.inner.isStreaming);
      assert.equal(JSON.parse((await readFile(target.file, "utf8")).trim().split("\n").find((line) => JSON.parse(line).type === "custom_message")).customType, WAKEUP_NOTIFICATION_TYPE);
    }
    const child = await f.create({ live: false });
    child.manager.appendCustomEntry("pi-web:subagent", {}); // Presence is sufficient; no parentSession header needed.
    const before = await readFile(child.file);
    await assert.rejects(f.runtime.schedule(source.id, { session_id: child.id, after_seconds: 0.01, message: "forbidden" }), /subagent/i);
    assert.deepEqual(await readFile(child.file), before);
    assert.ok(!f.reopened.includes(child.id));
    // Re-check at delivery too: a pending target that later acquires subagent metadata must not reopen.
    const changed = await f.create({ live: false });
    await f.runtime.schedule(source.id, { session_id: changed.id, after_seconds: 0.03, message: "now forbidden" });
    SessionManager.open(changed.file).appendCustomEntry("pi-web:subagent", {});
    await eventually(() => f.runtime.list().length === 0);
    await delay(80);
    assert.ok(!f.reopened.includes(changed.id));
    assert.equal(notifications(SessionManager.open(changed.file)).length, 0);
  });
});

test("cancel and runtime rebuild never replay timers; history reads preserve bytes/mtime and never start targets", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const source = await f.create(), target = await f.create({ live: false });
    const cancelled = await f.runtime.schedule(source.id, { session_id: target.id, after_seconds: 0.05, message: "cancel me" });
    await f.runtime.cancel(cancelled.wakeupId);
    await delay(100); // Verify cancellation on the original runtime, not hidden by disposing it.
    assert.deepEqual(f.reopened, []);
    assert.equal(target.faux.state.callCount, 0);
    assert.deepEqual(f.runtime.list(), []);
    await f.runtime.schedule(source.id, { session_id: target.id, after_seconds: 0.15, message: "lost on restart" });
    const before = await readFile(target.file), mtime = (await stat(target.file)).mtimeMs;
    const fromHistory = await f.runtime.history(target.id);
    assert.deepEqual(fromHistory.map((item) => [item.status, item.active]), [["cancelled", false], ["created", true]]);
    assert.deepEqual(await readFile(target.file), before);
    assert.equal((await stat(target.file)).mtimeMs, mtime);
    assert.deepEqual(f.reopened, []);
    const rebuilt = f.restart();
    assert.deepEqual(rebuilt.list(), []);
    const history = await rebuilt.history(target.id);
    assert.deepEqual(history.map((item) => [item.status, item.active]), [["cancelled", false], ["inactive", false]]);
    await delay(220);
    assert.deepEqual(await rebuilt.history(target.id), history);
    assert.deepEqual(await readFile(target.file), before);
    assert.equal((await stat(target.file)).mtimeMs, mtime);
    assert.deepEqual(f.reopened, []);
    assert.equal(f.registry.has(target.id), false);
    assert.equal(target.faux.state.callCount, 0);
    await assert.rejects(rebuilt.cancel(cancelled.wakeupId), /not pending/i);
  });
});

test("deleted target is never recreated or reopened when its timer fires", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const source = await f.create(), target = await f.create({ live: false });
    await f.runtime.schedule(source.id, { session_id: target.id, after_seconds: 0.04, message: "do not recreate" });
    await rm(target.file);
    await eventually(() => f.runtime.list().length === 0);
    await delay(50); // Let delivery's failed-history append settle too (the deleted file cannot record it).
    assert.equal(existsSync(target.file), false);
    assert.deepEqual(f.reopened, []);
    assert.equal(target.faux.state.callCount, 0);
    await assert.rejects(f.runtime.schedule(source.id, { session_id: target.id, after_seconds: 1, message: "still missing" }));
    assert.equal(existsSync(target.file), false);
  });
});

test("wakeups and ordinary prompts share real wrapper admission, not an entire model turn", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const connection = f.hold(), model = f.hold();
    let active = 0, maxActive = 0, preparations = 0, attempts = 0;
    const target = await f.create({ mcpHost: {
      async prepareForPrompt(signal) {
        preparations++;
        maxActive = Math.max(maxActive, ++active);
        try { await connection.promise; signal.throwIfAborted(); } finally { active--; }
      },
      dispose() {},
    } });
    const wrapper = target.wrapper;
    const acquire = wrapper.acquirePromptAdmission.bind(wrapper);
    wrapper.acquirePromptAdmission = () => { attempts++; return acquire(); }; // Observe, never replace, the real lock.
    target.faux.setResponses([model.response, answer("second wakeup"), answer("ordinary follow-up")]);
    await f.runtime.schedule(target.id, { after_seconds: 0.01, message: "first concurrent wakeup" });
    await f.runtime.schedule(target.id, { after_seconds: 0.01, message: "second concurrent wakeup" });
    await eventually(() => attempts === 2);
    assert.equal(active, 1);
    assert.equal(preparations, 1, "the second wakeup cannot overwrite the first MCP cancellation handle");
    let ordinaryAccepted = false;
    const ordinary = wrapper.send({ type: "prompt", message: "ordinary queued prompt", streamingBehavior: "followUp" })
      .then(() => { ordinaryAccepted = true; });
    await eventually(() => attempts === 3);
    assert.equal(ordinaryAccepted, false, "ordinary send must join the same admission queue");
    connection.release();
    await eventually(async () => model.entered && ordinaryAccepted
      && (await f.runtime.history(target.id)).every((item) => item.status === "submitted"));
    assert.equal(maxActive, 1);
    assert.equal(preparations, 1, "streaming follow-ups reuse the ready MCP host");
    assert.equal(target.faux.state.callCount, 1, "all admissions finish while the first model response is still held");
    assert.equal(wrapper.inner.isStreaming, true);
    model.release();
    await ordinary;
    await eventually(() => !wrapper.isRunning());
    assert.equal(notifications(target.manager).length, 2);
    assert.ok(wrapper.inner.agent.state.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("ordinary queued prompt")));
  });
});

test("deletion after a valid snapshot is rejected by real strict start before opening or creating services", { timeout: 20_000 }, async (t) => {
  await withFixture(async (f) => {
    const target = await f.create({ live: false });
    const starting = getRpcStartingSessionIds();
    assert.equal(getRpcSession(target.id), undefined);
    let rejection, opened, services;
    f.access.reopenSession = async (id, file) => {
      f.reopened.push(id); // Reaching here proves the host already read a valid snapshot.
      await rm(file);
      // Tripwires, not a fake strict-start implementation: old code must fail without
      // creating a replacement ID, services, loading extensions, or reaching a provider.
      opened = t.mock.method(SessionManager, "open", () => assert.fail("strict start reached SessionManager.open on a deleted file"));
      services = t.mock.method(SettingsManager, "create", () => assert.fail("strict start reached services preparation"));
      try { return (await startRpcSession(id, file, undefined, { requireExistingSession: true })).session; }
      catch (error) { rejection = error; throw error; }
    };
    await f.runtime.schedule(target.id, { after_seconds: 0.03, message: "deleted between snapshot and reopen" });
    await eventually(() => rejection !== undefined);
    assert.match(rejection.message, /not found|deleted|exist|ENOENT/i);
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(services.mock.callCount(), 0);
    assert.deepEqual(f.reopened, [target.id]);
    assert.equal(getRpcSession(target.id), undefined);
    assert.deepEqual(getRpcStartingSessionIds(), starting);
    assert.equal(existsSync(target.file), false);
    assert.equal(target.faux.state.callCount, 0);
    await delay(30); // Allow the non-recreating failed-history append to settle.
  });
});

test("host rejects a reopened wrapper whose actual session ID differs from the target", { timeout: 20_000 }, async () => {
  await withFixture(async (f) => {
    const target = await f.create({ live: false }), wrong = await f.create();
    f.access.reopenSession = async () => wrong.wrapper;
    await f.runtime.schedule(target.id, { after_seconds: 0.03, message: "must not reach the wrong session" });
    await eventually(async () => (await f.runtime.history(target.id))[0]?.status === "failed");
    const history = await f.runtime.history(target.id);
    assert.match(history[0].events.at(-1).error, /id|match/i);
    assert.equal(notifications(wrong.manager).length, 0);
    assert.equal(wrong.faux.state.callCount, 0);
    assert.equal(target.faux.state.callCount, 0);
    assert.equal(records(wrong.manager).length, 0);
  });
});
