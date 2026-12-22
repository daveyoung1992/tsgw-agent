import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { fsCache: false });
const { deliverNotice, checkNotice, pendingSubmissions } = await jiti.import("./delivery.ts");
const { writeUnflushedSession } = await jiti.import("../../lib/session-file-write.ts");
const unknown = { state: "unknown" };
const unsent = { state: "unsent" };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cron-delivery-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let session;
  t.after(async () => {
    await session?.abort();
    session?.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const faux = fauxProvider({ models: [{ id: "notice-test" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  const sessions = join(dir, "sessions");
  const empty = SessionManager.create(dir, sessions);
  const file = empty.getSessionFile();
  const root = empty.appendSessionInfo("Cron test");
  empty.appendCustomEntry("test-binding", { taskId: "task" });
  // A new manager buffers custom messages until a user or assistant message.
  // Exercise the same publish/reopen boundary as the target owner.
  assert.equal(writeUnflushedSession(empty, file, 0o600), true);
  const open = () => SessionManager.open(file, sessions);
  const manager = open();
  ({ session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel() }));
  await session.bindExtensions({});
  const notice = { deliveryId: `delivery-${session.sessionId}`, taskId: "task", content: "Isolated alert\nsecond line" };
  const send = () => deliverNotice(session, file, notice);
  const check = () => checkNotice(file, notice.deliveryId);
  function verify(receipt) {
    const items = open().getEntries().filter((e) => e.type === "custom_message" && e.customType === "router-cron-notice" &&
      e.details?.deliveryId === notice.deliveryId);
    assert.equal(items.length, 1);
    const [entry] = items;
    assert.deepEqual(receipt, { state: "delivered", entryId: entry.id });
    assert.equal(entry.display, true);
    assert.equal(entry.content, notice.content);
    assert.equal(entry.details.taskId, notice.taskId);
  }
  return { session, manager, root, file, faux, open, send, check, verify, notice };
}

test("first silent notice survives reopening an empty SDK session without starting a turn", async (t) => {
  const f = await fixture(t);
  assert.equal(f.open().buildSessionContext().messages.length, 0);
  const events = [];
  f.session.subscribe((event) => events.push(event.type));
  assert.deepEqual(await f.check(), unsent);
  const receipt = await f.send();
  f.verify(receipt);
  assert.equal(f.open().buildSessionContext().messages[0].details.deliveryId, f.notice.deliveryId);
  assert.deepEqual(await f.check(), receipt);
  assert.deepEqual(await f.send(), receipt);
  f.verify(receipt);
  assert.equal(events.filter((type) => type === "message_start").length, 1);
  assert.ok(!events.includes("agent_start"));
  assert.equal(f.faux.state.callCount, 0);
});

test("a busy faux turn leaves delivery in the outbox until an idle retry", { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  f.faux.setResponses([async () => { started.resolve(); await gate.promise; return fauxAssistantMessage("done"); }]);
  const spy = t.mock.method(f.session, "sendCustomMessage");
  const running = f.session.prompt("ordinary prompt");
  try {
    await started.promise;
    assert.deepEqual(await f.send(), unsent);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(await f.check(), unsent);
  } finally {
    gate.resolve();
    await running;
  }
  assert.deepEqual(await f.check(), unsent);
  f.verify(await f.send());
  assert.equal(f.faux.state.callCount, 1);
});

test("timeout before write freezes retries until the original SDK operation actually fails", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  const spy = t.mock.method(f.session, "sendCustomMessage", () => gate.promise, { times: 1 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = f.send();
  t.mock.timers.tick(60_000);
  assert.deepEqual(await first, unknown);
  assert.deepEqual(await f.check(), unknown);
  assert.deepEqual(await f.send(), unknown);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(pendingSubmissions(), 1);
  gate.reject(new Error("stopped before SDK append"));
  await gate.promise.catch(() => {});
  assert.equal(pendingSubmissions(), 0);
  assert.deepEqual(await f.check(), unsent);
  f.verify(await f.send());
  assert.equal(f.faux.state.callCount, 0);
});

test("the timed-out SDK call can still write and be reconciled before it returns", async (t) => {
  const f = await fixture(t);
  const submit = f.session.sendCustomMessage.bind(f.session);
  const write = Promise.withResolvers();
  const persisted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const spy = t.mock.method(f.session, "sendCustomMessage", async (...args) => {
    await write.promise;
    await submit(...args);
    persisted.resolve();
    await ack.promise;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = f.send();
  assert.deepEqual(await f.send(), unknown);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await first, unknown);
  assert.deepEqual(await f.send(), unknown);
  write.resolve();
  await persisted.promise;
  const receipt = await f.check();
  f.verify(receipt);
  assert.deepEqual(await f.send(), receipt);
  ack.resolve();
  await spy.mock.calls[0].result;
  assert.deepEqual(await f.send(), receipt);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(f.faux.state.callCount, 0);
});

test("a resolved SDK queue acknowledgement cannot authorize resending before a late write", async (t) => {
  const f = await fixture(t);
  const submit = f.session.sendCustomMessage.bind(f.session);
  let flush;
  const spy = t.mock.method(f.session, "sendCustomMessage", async (...args) => { flush = () => submit(...args); });
  assert.deepEqual(await f.send(), unknown);
  assert.deepEqual(await f.check(), unknown);
  assert.deepEqual(await f.send(), unknown);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(pendingSubmissions(), 1);
  await flush();
  assert.equal(pendingSubmissions(), 0);
  const receipt = await f.check();
  f.verify(receipt);
  assert.deepEqual(await f.send(), receipt);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(f.faux.state.callCount, 0);
});

test("lost acknowledgement after persistence reconciles even on an inactive branch", async (t) => {
  const f = await fixture(t);
  const submit = f.session.sendCustomMessage.bind(f.session);
  const spy = t.mock.method(f.session, "sendCustomMessage", async (...args) => {
    await submit(...args);
    f.manager.branch(f.root);
    f.manager.appendSessionInfo("different branch");
    throw new Error("lost receipt");
  });
  const receipt = await f.send();
  f.verify(receipt);
  assert.ok(!f.open().getBranch().some((entry) => entry.id === receipt.entryId));
  assert.deepEqual(await f.check(), receipt);
  assert.deepEqual(await f.send(), receipt);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(f.faux.state.callCount, 0);
});

test("missing, torn, corrupt or mismatched targets never authorize a send", async (t) => {
  const f = await fixture(t);
  const spy = t.mock.method(f.session, "sendCustomMessage");
  const saved = await readFile(f.file, "utf8");
  await rm(f.file);
  assert.deepEqual(await f.check(), unknown);
  assert.deepEqual(await f.send(), unknown);
  for (const data of ["", saved + '{"type":', saved + "broken\n", saved + "{}\n"]) {
    await writeFile(f.file, data);
    assert.deepEqual(await f.check(), unknown);
    assert.deepEqual(await f.send(), unknown);
    assert.equal(await readFile(f.file, "utf8"), data);
  }
  await writeFile(f.file, saved.replace(f.session.sessionId, "other-session"));
  assert.deepEqual(await f.send(), unknown);
  assert.equal(spy.mock.callCount(), 0);
  await writeFile(f.file, saved);
  f.verify(await f.send());
});
