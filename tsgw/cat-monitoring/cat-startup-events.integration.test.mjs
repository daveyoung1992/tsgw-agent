import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("../../lib/rpc-manager.ts");
const { POST } = await jiti.import("../../app/api/agent/[id]/route.ts");

test("a real initial session_start error is logged once and replayed as a notice", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  const dir = await mkdtemp(join(tmpdir(), "pi-web-cat-startup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ models: [{ id: "cat-startup" }] });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [(pi) => pi.on("session_start", () => { throw new Error("isolated startup hook failure"); })],
    },
  });
  const { session: inner } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir), model: faux.getModel("cat-startup") });
  const wrapper = new AgentSessionWrapper(inner, { startupIssues: [{ type: "warning", message: "isolated loader diagnostic" }] });
  t.after(() => wrapper.shutdown());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(inner.sessionId));
  assert.match(warnings[0], /isolated startup hook failure/);

  const first = [], second = [];
  const stopFirst = wrapper.onEvent((event) => first.push(event));
  stopFirst();
  const stopSecond = wrapper.onEvent((event) => second.push(event));
  stopSecond();
  assert.deepEqual(second, first);
  assert.equal(first.length, 2);
  assert.ok(first.every((event) => event.type === "extension_ui_request" && event.method === "notify"));
  assert.match(first[1].message, /isolated startup hook failure/);
  assert.equal(warnings.length, 1, "replayed startup notices do not log the original error again");
});

for (const [thrownStatus, expectedStatus, refusal] of [[404, 404, true], [409, 409, true], [undefined, 500, false], [418, 500, false]]) {
  test(`agent route logs unexpected failures with the final HTTP status (${thrownStatus ?? "untyped"})`, async (t) => {
    const logs = [];
    t.mock.method(console, "error", (_prefix, context) => logs.push(context));
    const id = `cat-route-status-${expectedStatus}-${thrownStatus}`;
    const registry = globalThis.__piSessions ??= new Map();
    registry.set(id, {
      isAlive: () => true,
      evictIfDiskAhead: () => false,
      async send() { throw Object.assign(new Error("isolated route failure"), { status: thrownStatus, refusal }); },
    });
    t.after(() => registry.delete(id));
    const response = await POST(new Request(`http://localhost/api/agent/${id}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "prompt", message: "not accepted" }),
    }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(await response.json(), { error: "isolated route failure", code: "prompt_rejected", accepted: false });
    if (expectedStatus === 409) {
      assert.deepEqual(logs, []);
      return;
    }
    assert.deepEqual(logs, [{ source: "agent-api", status: expectedStatus, operation: "prompt", session_id: id }]);
  });
}
