import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "goal-child-usage-"));
Object.assign(process.env, { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", PI_WEB_DISABLE_MCP: "1" });
const pi = await import("@earendil-works/pi-coding-agent");
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper } = await jiti.import("../../lib/agent-session-wrapper.ts");
const { createSubagentController } = await jiti.import("../../lib/subagent-runtime.ts");
const { createSubagentExtension } = await jiti.import("../../lib/subagent-extension.ts");
const { GOAL_CONTROL_CHANNEL, createChildUsageReader } = await jiti.import("./index.ts");
const empty = { count: 0, requests: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0, partial: false };
const answer = (input, output) => {
  const msg = fauxAssistantMessage("report");
  return { ...msg, usage: { ...msg.usage, input, output, cacheRead: 3, cacheWrite: 2, totalTokens: input + output + 5 } };
};
const agent = (id, resume) => fauxAssistantMessage([fauxToolCall("Agent", {
  description: "usage", prompt: "report", ...(resume ? { resume } : { subagent_type: "fixture" }),
}, { id })], { stopReason: "toolUse" });

test.after(() => rm(root, { recursive: true, force: true }));

test("GoalControl reads a foreground Agent in flight and after resume, eviction, branch navigation and reload", async (t) => {
  await mkdir(join(root, "agents"));
  await writeFile(join(root, "agents/fixture.md"), ["---", "description: Usage fixture", "tools: read",
    "load_extensions: false", "load_skills: false", "---", "Report."].join("\n"));
  const bus = pi.createEventBus();
  const faux = fauxProvider({ models: [{ id: "fixture" }] });
  const modelRuntime = await pi.ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const sessions = globalThis.__piSessions = new Map();
  const controller = createSubagentController({
    getSession: id => sessions.get(id),
    registerSession(inner) {
      const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
      sessions.set(inner.sessionId, wrapper);
      wrapper.start();
      return wrapper;
    },
    isBuiltInSubagentsEnabled: () => true, invalidateSessionList() {},
    resolveSessionPath: async () => null, reopenSession: async () => { throw Error("Unexpected reopen"); },
  });
  const services = await pi.createAgentSessionServices({ cwd: root, agentDir: root, modelRuntime,
    settingsManager: pi.SettingsManager.inMemory({ cacheWarming: "off" }), resourceLoaderOptions: {
      eventBus: bus, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createSubagentExtension(controller.extensionRuntime, () => [])],
    } });
  const parent = pi.SessionManager.create(root);
  const { session } = await pi.createAgentSessionFromServices({ services, sessionManager: parent, model: faux.getModel("fixture") });
  const wrapper = new AgentSessionWrapper(session, { goalControlBus: bus });
  sessions.set(session.sessionId, wrapper);
  t.after(() => { for (const item of sessions.values()) item.destroy(); delete globalThis.__piSessions; });
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  let control;
  bus.emit(GOAL_CONTROL_CHANNEL, { sessionId: session.sessionId, accept(c) { control = c; } });
  const usage = control.childUsage;
  assert.deepEqual(usage(0), empty);
  assert.deepEqual(usage(NaN), { ...empty, partial: true });
  let live;
  faux.setResponses([agent("first"), async () => { live = usage(0); return fauxAssistantMessage("first"); }, fauxAssistantMessage("done")]);
  await session.prompt("delegate");
  assert.deepEqual(live, { ...empty, count: 1, elapsedMs: live?.elapsedMs });
  const first = usage(0);
  const firstLeaf = parent.getLeafId();
  const child = [...sessions.values()].find(item => item !== wrapper);
  const childManager = child.inner.sessionManager;
  // The SDK's faux provider simulates cache writes on the first prompt, then reads on resume.
  const lastUsage = () => childManager.getEntries().findLast(e => e.message?.role === "assistant").message.usage;
  const a = lastUsage();
  assert.ok(a.cacheWrite > 0);
  assert.deepEqual(first, { ...empty, count: 1, requests: 1, inputTokens: a.totalTokens - a.output, outputTokens: a.output, elapsedMs: first.elapsedMs });
  childManager.appendMessage(answer(1000, 999)); // direct chat outside either run
  faux.setResponses([agent("second", child.sessionId), fauxAssistantMessage("second report"), fauxAssistantMessage("done")]);
  await session.prompt("resume");
  const secondLeaf = parent.getLeafId();
  const entries = childManager.getEntries();
  const since = entries.find(e => e.data?.parentToolCallId === "second").data.dispatchedAt;
  const elapsed = entries.filter(e => e.data?.status === "running").map((e, i) =>
    Date.parse(entries.filter(r => r.data?.completedAt)[i].data.completedAt) - Date.parse(e.timestamp));
  const b = lastUsage();
  assert.ok(b.cacheRead > 0);
  const second = { ...empty, count: 1, requests: 1, inputTokens: b.totalTokens - b.output, outputTokens: b.output, elapsedMs: elapsed[1] };
  assert.deepEqual(usage(since), second);
  const both = { ...empty, count: 2, requests: 2, inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: a.output + b.output, elapsedMs: elapsed[0] + elapsed[1] };
  assert.deepEqual(usage(0), both);
  child.destroy();
  sessions.delete(child.sessionId);
  assert.deepEqual(createChildUsageReader(pi.SessionManager.open(parent.getSessionFile())).snapshot(0), both);
  await rm(childManager.getSessionFile()); // the active parent retains only the counters
  assert.equal(createChildUsageReader(parent).snapshot(0).partial, true);
  parent.branch(firstLeaf);
  assert.deepEqual(usage(0), first);
  parent.branch(secondLeaf);
  assert.deepEqual(usage(0), both);
  wrapper.destroy();
  assert.deepEqual(usage(0), { ...empty, partial: true });
});

function result(parent, id, child, completedAt, toolName = "Agent") {
  const details = { kind: "pi-web-subagent", sessionId: child.getSessionId(), completedAt };
  parent.appendMessage({ role: "toolResult", toolName, toolCallId: id, details, isError: false, content: [], timestamp: Date.now() });
  return details;
}

function history(parent) {
  const child = pi.SessionManager.create(root);
  child.appendCustomEntry("pi-web:subagent", { version: 1, parentSessionId: parent.getSessionId(),
    parentSessionPath: parent.getSessionFile(), parentToolCallId: "old" });
  return child;
}

function legacyRun(child, message, start) {
  const at = ms => new Date(ms).toISOString();
  child.appendCustomEntry("pi-web:subagent-status", { version: 1, status: "queued" });
  child.appendCustomEntry("pi-web:subagent-status", { version: 1, status: "running" });
  child.appendMessage(message);
  child.appendCustomEntry("pi-web:subagent-result", { version: 1, status: "completed", completedAt: at(start + 50) });
  return at(start + 50);
}

test("legacy resume is attributable by completion, with no double count for collection or notification", () => {
  const parent = pi.SessionManager.create(root);
  const child = history(parent);
  legacyRun(child, answer(100, 500), Date.now() - 500);
  parent.appendMessage(agent("resume", child.getSessionId()));
  const end = legacyRun(child, answer(5, 6), Date.now());
  const details = result(parent, "resume", child, end);
  result(parent, "poll", child, end, "get_subagent_result");
  parent.appendCustomMessageEntry("pi-web:subagent-notification", "report", true, details);
  const usage = createChildUsageReader(parent).snapshot;
  const measured = usage(0);
  assert.deepEqual(measured, { ...empty, count: 1, requests: 1, inputTokens: 10, outputTokens: 6, elapsedMs: measured.elapsedMs });
  assert.deepEqual(usage(0), measured);
  const fork = pi.SessionManager.create(root);
  result(fork, "resume", child, end);
  assert.deepEqual(createChildUsageReader(fork).snapshot(0), { ...empty, partial: true });
});

test("parallel runs add their own active durations, deduplicate entries and retain cancelled tokens", () => {
  const parent = pi.SessionManager.create(root);
  const { remember, snapshot } = createChildUsageReader(parent);
  for (const [id, start] of [["a", 100], ["b", 110], ["before", 99]]) {
    const child = history(parent);
    child.appendCustomEntry("pi-web:subagent-status", { status: "queued", dispatchedAt: start, parentToolCallId: id });
    child.appendCustomEntry("pi-web:subagent-status", { status: "running" });
    child.appendMessage(answer(5, 3));
    child.appendMessage({ ...answer(7, 4), stopReason: "aborted" });
    const end = new Date(start + 105).toISOString();
    child.appendCustomEntry("pi-web:subagent-result", { completedAt: end });
    const entries = child.getEntries().map(e => e.data?.status === "running" ? { ...e, timestamp: new Date(start + 5).toISOString() } : e);
    remember({ getSessionId: () => child.getSessionId(), getEntries: () => entries.concat(entries) });
    result(parent, id, child, end);
    result(parent, id, child, end);
  }
  assert.deepEqual(snapshot(100), { count: 2, requests: 2, inputTokens: 44, outputTokens: 14, elapsedMs: 200, partial: false });
});

test("interrupted runs keep observed usage without charging time through the restart", () => {
  const parent = pi.SessionManager.create(root);
  const child = history(parent);
  child.appendCustomEntry("pi-web:subagent-status", { version: 1, status: "running" });
  child.appendMessage(answer(5, 3));
  result(parent, "old", child);
  assert.deepEqual(createChildUsageReader(parent).snapshot(0), {
    count: 1, requests: 1, inputTokens: 10, outputTokens: 3, elapsedMs: 0, partial: true,
  });
});

test("unreadable children and invalid usage do not erase other known counts", () => {
  const parent = pi.SessionManager.create(root);
  const child = history(parent);
  const end = legacyRun(child, { ...answer(1, 2), usage: { input: -1, output: 2 } }, Date.now());
  result(parent, "old", child, end);
  result(parent, "missing", history(parent), end);
  const measured = createChildUsageReader(parent).snapshot(0);
  assert.deepEqual(measured, { ...empty, count: 1, requests: 1, outputTokens: 2, elapsedMs: measured.elapsedMs, partial: true });
});
