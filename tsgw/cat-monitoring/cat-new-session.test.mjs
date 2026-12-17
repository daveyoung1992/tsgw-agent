import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("../../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true, alias: { "react/jsx-runtime": fileURLToPath(import.meta.resolve("react/jsx-runtime")), react: shimPath } });
const { renderHook } = await import(shimPath);
const { useAgentSession } = await jiti.import("../../hooks/useAgentSession.ts");
globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };

for (const status of ["network", 502, 400]) {
  test(`new-session startup handles ${status} and logs unexpected failures locally`, async (t) => {
    const logs = [];
    t.mock.method(console, "error", (_prefix, context, error) => {
      if (context?.source === "agent-new-request") logs.push(error);
    });
    const originalFetch = globalThis.fetch;
    let created = false;
    globalThis.fetch = async (url) => {
      if (url.startsWith("/api/models")) return Response.json({ models: {}, modelList: [] });
      assert.equal(url, "/api/agent/new");
      if (status === "network") throw new TypeError("CAT test connection reset");
      return Response.json({ error: "CAT test unavailable" }, { status });
    };
    const hook = renderHook(useAgentSession, {
      session: null, newSessionCwd: "/project", newSessionDraftKey: "new:cat-test",
      onSessionCreated: () => { created = true; },
    });
    try {
      await settle();
      hook.flush();
      await hook.result.handleSend("first message");
      await settle();
      hook.flush();
      assert.equal(created, false);
      assert.equal(hook.result.agentRunning, false);
      assert.equal(logs.length, status === 400 ? 0 : 1);
      if (logs.length) {
        assert.equal(logs[0].message, status === "network" ? "CAT test connection reset" : "CAT test unavailable");
      }
    } finally {
      hook.unmount();
      globalThis.fetch = originalFetch;
    }
  });
}
