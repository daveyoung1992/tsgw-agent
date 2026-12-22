import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { fsCache: false });
const { createAdapter, createNoticeSnapshot, updateNoticeSnapshot, listNotices, markSeen } = await jiti.import("./adapter.ts");
const { AgentSessionWrapper } = await jiti.import("../../lib/agent-session-wrapper.ts");
const { CRON_TARGET_META_TYPE } = await jiti.import("./target.ts");
const { getAdditionalAllowedRoots } = await jiti.import("../../lib/allowed-roots.ts");
const unsent = { state: "unsent" };
const unknown = { state: "unknown" };

async function fixture(t) {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "cron-adapter-"));
  const agentDir = join(dir, "agent");
  const root = join(agentDir, "sessions");
  const cwd = join(dir, "project");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(cwd);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const allowedRoots = new Set(getAdditionalAllowedRoots());
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const faux = fauxProvider({ models: [{ id: "cron-adapter-test" }] });
  const registry = new Map();
  const owners = new Set();
  const wrappers = new Set();
  const stateFile = join(dir, "state.json");
  let opens = 0;
  t.after(async () => {
    for (const wrapper of wrappers) {
      await wrapper.inner.abort();
      await wrapper.shutdown();
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    getAdditionalAllowedRoots().clear();
    for (const path of allowedRoots) getAdditionalAllowedRoots().add(path);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd, agentDir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  const access = {
    getSession: id => registry.get(id),
    hasOwner: id => owners.has(id) || !!registry.get(id)?.isAlive(),
    async reopenSession(id, file) {
      if (registry.get(id)?.isAlive()) return registry.get(id);
      opens++;
      const manager = SessionManager.open(file);
      assert.equal(manager.getSessionId(), id);
      const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel() });
      const wrapper = new AgentSessionWrapper(session);
      registry.set(id, wrapper);
      wrappers.add(wrapper);
      wrapper.start();
      wrapper.beginExtensionBinding();
      return wrapper;
    },
  };
  function existing(customize = () => {}, options = {}) {
    const manager = SessionManager.create(cwd, undefined, options);
    manager.appendSessionInfo("Existing session");
    customize(manager);
    manager.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
    return { id: manager.getSessionId(), file: manager.getSessionFile() };
  }
  function task(id) {
    return { id: "task-A", name: "Service health", cwd, ...(id ? { notificationSessionId: id } : {}), bindingGeneration: 3 };
  }
  function delivery(id = "first") {
    return { deliveryId: `${dir}-${id}`, content: `Observed failure ${id}`, state: "pending" };
  }
  const adapter = createAdapter(access);
  async function close(id) {
    await registry.get(id)?.shutdown();
    registry.delete(id);
  }
  return { dir, root, cwd, stateFile, faux, registry, owners, access, adapter, existing, task, delivery, close, get opens() { return opens; } };
}

function snapshot(task, delivery) {
  return JSON.parse(JSON.stringify({ task, delivery }));
}

function verifyReceipt(file, delivery, receipt) {
  const manager = SessionManager.open(file);
  const entries = manager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "router-cron-notice"
    && entry.details?.deliveryId === delivery.deliveryId);
  assert.equal(entries.length, 1);
  assert.deepEqual(receipt, { state: "delivered", entryId: entries[0].id });
  assert.equal(entries[0].display, true);
  assert.equal(entries[0].content, delivery.content);
  assert.equal(entries[0].details.taskId, "task-A");
  return manager;
}

test("validate reads ordinary saved sessions and forks without reopening; rejects hidden, foreign and unconfirmed targets", async t => {
  const f = await fixture(t);
  const original = f.existing();
  const fork = f.existing(() => {}, { parentSession: original.file });
  const root = await f.adapter.validate(original.id, f.cwd);
  assert.equal(root.path, f.root);
  assert.deepEqual(await f.adapter.validate(fork.id, f.cwd), root);
  for (const kind of ["pi-web:side", "pi-web:subagent"]) {
    const hidden = f.existing(manager => manager.appendCustomEntry(kind, {}));
    await assert.rejects(f.adapter.validate(hidden.id, f.cwd));
  }
  await assert.rejects(f.adapter.validate(original.id, f.dir));
  await assert.rejects(f.adapter.validate("missing-id", f.cwd));
  assert.equal(f.opens, 0);
  assert.equal(f.faux.state.callCount, 0);
});

test("offline binding persists sending before silent dispatch; repeated receipt is branch-independent and does not reopen", async t => {
  const f = await fixture(t);
  const existing = f.existing();
  const task = f.task(existing.id);
  task.rootIdentity = await f.adapter.validate(existing.id, f.cwd);
  const delivery = f.delivery();
  const saved = [];
  const save = () => saved.push(snapshot(task, delivery));
  const receipt = await f.adapter.dispatch(task, delivery, save);
  const manager = verifyReceipt(existing.file, delivery, receipt);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].delivery.state, "sending");
  assert.equal(saved[0].delivery.targetId, existing.id);
  assert.equal(saved[0].delivery.generation, 3);
  assert.equal(task.notificationSessionId, existing.id);
  assert.equal(f.opens, 1);
  await f.close(existing.id);
  manager.branch(manager.getEntries()[0].id);
  manager.appendSessionInfo("Renamed on another branch");
  delivery.state = "unknown";
  assert.deepEqual(await createAdapter(f.access).dispatch(task, delivery, save), receipt);
  assert.equal(saved.length, 1);
  assert.equal(f.opens, 1);
  assert.equal(f.faux.state.callCount, 0);
  const notices = updateNoticeSnapshot(createNoticeSnapshot(), { deliveryId: delivery.deliveryId, sessionId: existing.id, entryId: receipt.entryId });
  assert.equal(updateNoticeSnapshot(notices, notices.notices[0]), notices);
  assert.equal(listNotices(notices, "user").length, 1);
  assert.equal(listNotices(markSeen(notices, "user", existing.id, notices.lastNoticeSeq), "user").length, 0);
});

test("busy owner leaves outbox pending and sends only after the actual SDK turn completes", async t => {
  const f = await fixture(t);
  const existing = f.existing();
  const wrapper = await f.access.reopenSession(existing.id, existing.file);
  await wrapper.waitUntilReady();
  const task = f.task(existing.id);
  const delivery = f.delivery();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  f.faux.setResponses([async () => { entered.resolve(); await gate.promise; return fauxAssistantMessage("done"); }]);
  const running = wrapper.inner.prompt("normal model turn");
  const send = t.mock.method(wrapper.inner, "sendCustomMessage");
  try {
    await entered.promise;
    assert.deepEqual(await f.adapter.dispatch(task, delivery, () => assert.fail("busy delivery must not enter sending")), unsent);
    assert.equal(send.mock.callCount(), 0);
  } finally {
    gate.resolve();
    await running;
  }
  verifyReceipt(existing.file, delivery, await f.adapter.dispatch(task, delivery, () => {}));
  assert.equal(f.opens, 1);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(f.faux.state.callCount, 1);
});

test("missing file with an owner, inaccessible project or incomplete scan preserves the old binding", async t => {
  const f = await fixture(t);
  const existing = f.existing();
  const task = f.task(existing.id);
  task.rootIdentity = await f.adapter.validate(existing.id, f.cwd);
  const delivery = f.delivery();
  const save = () => assert.fail("unconfirmed absence cannot create another binding");
  assert.equal(await f.adapter.missing(task), false);
  assert.equal(await f.adapter.missing(f.task()), false);
  await fs.rename(f.cwd, `${f.cwd}-offline`);
  assert.equal(await f.adapter.missing(task), false);
  assert.deepEqual(await f.adapter.dispatch(task, delivery, save), unsent);
  await fs.rename(`${f.cwd}-offline`, f.cwd);
  const readdir = fs.readdir;
  const denied = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === dirname(existing.file)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return readdir(path, ...args);
  });
  assert.deepEqual(await f.adapter.dispatch(task, delivery, save), unsent);
  assert.equal(await f.adapter.missing(task), false);
  denied.mock.restore();
  await fs.unlink(existing.file);
  f.owners.add(existing.id);
  assert.equal(await f.adapter.missing(task), false);
  assert.deepEqual(await f.adapter.dispatch(task, delivery, save), unsent);
  assert.equal(task.notificationSessionId, existing.id);
  assert.equal(task.bindingGeneration, 3);
  assert.equal(task.intent, undefined);
  assert.deepEqual(await SessionManager.listAll(), []);
  f.owners.clear();
  assert.equal(await f.adapter.missing(f.task(existing.id)), false, "absence needs the persisted root identity");
  assert.deepEqual(await f.adapter.dispatch(f.task(existing.id), delivery, save), unsent);
  assert.equal(await f.adapter.missing(task), true);
  await fs.rename(f.root, `${f.root}-offline`);
  await fs.mkdir(f.root);
  assert.equal(await f.adapter.missing(task), false, "replacement root is not deletion evidence");
  await fs.rmdir(f.root);
  await fs.rename(`${f.root}-offline`, f.root);
  const receipt = await f.adapter.dispatch(task, delivery, () => {});
  assert.equal(task.bindingGeneration, 4);
  assert.notEqual(task.notificationSessionId, existing.id);
  const [created] = await SessionManager.listAll();
  verifyReceipt(created.path, delivery, receipt);
  const another = f.delivery("next");
  verifyReceipt(created.path, another, await f.adapter.dispatch(task, another, () => {}));
  assert.equal((await SessionManager.listAll()).length, 1);
  assert.equal(f.faux.state.callCount, 0);
});

for (const phase of ["intent", "binding", "sending"]) {
  test(`lost acknowledgement at ${phase} resumes the saved reservation and never duplicates the session`, async t => {
    const f = await fixture(t);
    let task = f.task();
    let delivery = f.delivery();
    let durable;
    const save = () => {
      durable = snapshot(task, delivery);
      writeFileSync(f.stateFile, JSON.stringify(durable));
      if (task.intent) assert.equal(existsSync(join(f.root, task.intent.relativeFile)), false);
      if (delivery.state === "sending") {
        const manager = f.registry.get(delivery.targetId).inner.sessionManager;
        assert.ok(!manager.getEntries().some(entry => entry.customType === "router-cron-notice"));
      }
      const step = task.intent ? "intent" : delivery.state === "sending" ? "sending" : "binding";
      if (step === phase) throw new Error("simulated stop after durable save");
    };
    await assert.rejects(f.adapter.dispatch(task, delivery, save), /simulated stop/);
    const reservedId = durable.task.intent?.sessionId ?? durable.task.notificationSessionId;
    const sessions = await SessionManager.listAll();
    assert.equal(sessions.length, phase === "intent" ? 0 : 1);
    if (phase === "sending") await f.close(reservedId);
    ({ task, delivery } = JSON.parse(readFileSync(f.stateFile, "utf8")));
    const recovered = createAdapter(f.access);
    if (delivery.state === "sending") {
      assert.deepEqual(await recovered.dispatch(task, delivery, () => assert.fail("reconciliation must not send")), unsent);
      delivery.state = "unsent";
    }
    const receipt = await recovered.dispatch(task, delivery, () => {});
    assert.equal(task.notificationSessionId, reservedId);
    assert.equal(task.bindingGeneration, 3);
    assert.equal(task.intent, undefined);
    const [created] = await SessionManager.listAll();
    assert.equal(created.id, reservedId);
    assert.equal((await SessionManager.listAll()).length, 1);
    const manager = verifyReceipt(created.path, delivery, receipt);
    assert.deepEqual(manager.getEntries().find(entry => entry.customType === CRON_TARGET_META_TYPE).data,
      { taskId: task.id, sessionId: reservedId, generation: 3 });
    assert.equal(f.faux.state.callCount, 0);
  });
}

test("published reservation with a failed binding save resumes the exact session", async t => {
  const f = await fixture(t);
  let task = f.task();
  let delivery = f.delivery();
  let durable;
  await assert.rejects(f.adapter.dispatch(task, delivery, () => {
    if (!task.intent) throw new Error("binding commit failed");
    durable = snapshot(task, delivery);
  }), /binding commit failed/);
  const reservedId = durable.task.intent.sessionId;
  assert.deepEqual((await SessionManager.listAll()).map(row => row.id), [reservedId]);
  ({ task, delivery } = structuredClone(durable));
  const receipt = await createAdapter(f.access).dispatch(task, delivery, () => {});
  assert.equal(task.notificationSessionId, reservedId);
  const [created] = await SessionManager.listAll();
  verifyReceipt(created.path, delivery, receipt);
  assert.equal((await SessionManager.listAll()).length, 1);
});

test("unknown notices only reconcile their original target after deletion and independent rebinding", async t => {
  const f = await fixture(t);
  const old = f.existing();
  const task = f.task(old.id);
  task.rootIdentity = await f.adapter.validate(old.id, f.cwd);
  const delivery = f.delivery();
  const wrapper = await f.access.reopenSession(old.id, old.file);
  await wrapper.waitUntilReady();
  const send = wrapper.inner.sendCustomMessage.bind(wrapper.inner);
  let flush;
  const spy = t.mock.method(wrapper.inner, "sendCustomMessage", async (...args) => { flush = () => send(...args); });
  assert.deepEqual(await f.adapter.dispatch(task, delivery, () => {}), unknown);
  assert.equal(delivery.state, "sending");
  delivery.state = "unknown";
  assert.deepEqual(await f.adapter.dispatch(task, delivery, () => assert.fail("unknown must not send")), unknown);
  assert.equal(spy.mock.callCount(), 1);
  await flush();
  const receipt = await f.adapter.dispatch(task, delivery, () => assert.fail("reconciliation is read-only"));
  verifyReceipt(old.file, delivery, receipt);
  await f.close(old.id);
  const savedBytes = await fs.readFile(old.file);
  await fs.unlink(old.file);
  assert.deepEqual(await f.adapter.dispatch(task, delivery, () => assert.fail("deleted unknown must stay frozen")), unknown);
  const fresh = f.delivery("independent");
  const freshReceipt = await f.adapter.dispatch(task, fresh, () => {});
  assert.equal(task.bindingGeneration, 4);
  assert.equal(delivery.targetId, old.id);
  assert.equal(delivery.generation, 3);
  const [created] = await SessionManager.listAll();
  verifyReceipt(created.path, fresh, freshReceipt);
  await fs.writeFile(old.file, savedBytes);
  assert.deepEqual(await f.adapter.dispatch(task, delivery, () => assert.fail("old target only")), receipt);
  assert.equal(task.notificationSessionId, created.id);
  assert.equal(f.faux.state.callCount, 0);
});

test("two deliveries for the same unbound task reuse one reservation", async t => {
  const f = await fixture(t);
  const task = f.task();
  const first = f.delivery("one");
  const second = f.delivery("two");
  const receipts = await Promise.all([first, second].map(delivery => f.adapter.dispatch(task, delivery, () => {})));
  const [created] = await SessionManager.listAll();
  assert.equal((await SessionManager.listAll()).length, 1);
  verifyReceipt(created.path, first, receipts[0]);
  verifyReceipt(created.path, second, receipts[1]);
  assert.equal(f.opens, 1);
  assert.equal(f.faux.state.callCount, 0);
});
