import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import Sentry from "@sentry/nextjs";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { logAgentError, logAgentEventError } = await jiti.import("./index.ts");
const { onRequestError, register } = await jiti.import("../../instrumentation.ts");

test("the former client initialization and public CAT config entries are gone", () => {
  for (const path of ["instrumentation-client.ts", "sentry.server.config.ts", "app/api/cat-config/route.ts"]) {
    assert.equal(existsSync(new URL(`../../${path}`, import.meta.url)), false, path);
  }
});

test("Edge registration leaves Sentry uninitialized even with SENTRY_DSN set", async () => {
  const previousRuntime = process.env.NEXT_RUNTIME;
  const previousDsn = process.env.SENTRY_DSN;
  process.env.NEXT_RUNTIME = "edge";
  process.env.SENTRY_DSN = "https://public@telemetry.invalid/10";
  try {
    await register();
    assert.equal(Sentry.getClient(), undefined);
  } finally {
    if (previousRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = previousRuntime;
    if (previousDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previousDsn;
  }
});

test("request and agent errors log locally without creating Sentry envelopes", async (t) => {
  const envelopes = [];
  Sentry.init({
    dsn: "https://public@telemetry.invalid/10", defaultIntegrations: [], sendClientReports: false,
    transport: () => ({
      send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; },
      flush: async () => true,
    }),
  });
  t.after(() => Sentry.close(2000));
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const requestError = new Error("request failed");
  const connectionError = new Error("connection failed");
  onRequestError(requestError);
  logAgentError(connectionError, { source: "test" });
  logAgentError(new DOMException("stopped", "AbortError"), { source: "test" });
  logAgentEventError({ type: "message_end", message: {
    role: "assistant", stopReason: "error", errorMessage: "model failed", provider: "test", model: "stub",
  } }, "session-a");
  logAgentEventError({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } }, "session-a");
  logAgentEventError({ type: "message_end", message: { role: "toolResult", isError: true } }, "session-a");
  logAgentEventError({ type: "prompt_error", errorMessage: "prompt failed" }, "session-a");
  logAgentEventError({ type: "extension_error", error: "extension failed" }, "session-a");
  await Sentry.flush(2000);
  assert.deepEqual(envelopes, []);
  assert.equal(logs[0].at(-1), requestError);
  assert.equal(logs[1].at(-1), connectionError);
  assert.deepEqual(logs.slice(2).map(([, context, error]) => [context.source, context.session_id, error.message]), [
    ["provider", "session-a", "model failed"],
    ["prompt_error", "session-a", "prompt failed"],
    ["extension_error", "session-a", "extension failed"],
  ]);
});
