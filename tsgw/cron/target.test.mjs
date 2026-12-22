import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url);
const { prepareTarget, publishTarget, resolveTarget, captureTargetRoot, CRON_TARGET_META_TYPE } = await jiti.import("./target.ts");
const { resolveSessionPath, listAllSessions, cacheSessionPath } = await jiti.import("../../lib/session-reader.ts");
const { getAdditionalAllowedRoots } = await jiti.import("../../lib/allowed-roots.ts");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const found = file => ({ status: "found", file });
const absent = { status: "not_found" };
const uncertain = { status: "indeterminate" };

async function fixture(t) {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "cron-target-"));
  const agent = join(dir, "agent");
  const root = join(agent, "sessions");
  const cwd = join(dir, "project");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(cwd);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const roots = new Set(getAdditionalAllowedRoots());
  process.env.PI_CODING_AGENT_DIR = agent;
  t.mock.method(ModelRuntime, "create", () => assert.fail("target must not load models"));
  t.mock.method(SettingsManager, "create", () => assert.fail("target must not load project resources"));
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    getAdditionalAllowedRoots().clear();
    for (const allowed of roots) getAdditionalAllowedRoots().add(allowed);
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, agent, root, cwd };
}

async function sdkSession(cwd, options, customize = () => {}) {
  const manager = SessionManager.create(cwd, undefined, options);
  manager.appendSessionInfo("Existing ordinary session");
  customize(manager);
  manager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
  const file = manager.getSessionFile();
  return { id: manager.getSessionId(), file };
}

function fail(code) { return Object.assign(new Error(code), { code }); }

// Run a fresh process, using only a temporary agent and the actual installed SDK.
function child(f, script) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { createJiti } from 'jiti';
    const jiti = createJiti(import.meta.url);
    const { prepareTarget, publishTarget } = await jiti.import('./tsgw/cron/target.ts');
    const intentPath = ${JSON.stringify(join(f.dir, "intent.json"))};
    ${script}
  `], { cwd: repo, env: { ...process.env, PI_CODING_AGENT_DIR: f.agent }, encoding: "utf8", timeout: 30_000 });
}

async function intentFor(f) {
  const intent = await prepareTarget(f.cwd, "Service check", "task-A", 3);
  await fs.writeFile(join(f.dir, "intent.json"), JSON.stringify(intent));
  return intent;
}

async function assertOne(f, intent) {
  const file = join(f.root, intent.relativeFile);
  const list = await SessionManager.listAll();
  assert.deepEqual(list.map(row => row.id), [intent.sessionId]);
  assert.equal(list[0].name, "Service check");
  assert.deepEqual(await fs.readdir(dirname(file)), [basename(file)]);
  assert.equal(await fs.readFile(file, "utf8"), intent.content);
  const manager = SessionManager.open(file);
  assert.equal(manager.getSessionId(), intent.sessionId);
  assert.equal(manager.getHeader().cwd, f.cwd);
  assert.equal(manager.getHeader().parentSession, undefined);
  assert.deepEqual(manager.getEntries().find(entry => entry.customType === CRON_TARGET_META_TYPE).data,
    { taskId: intent.taskId, generation: intent.generation, sessionId: intent.sessionId });
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  return file;
}

test("uncached real SDK discovery finds renamed, forked and header-only targets; stale cache cannot establish absence", async t => {
  const f = await fixture(t);
  const existing = await sdkSession(f.cwd, { parentSession: join(f.root, "ancestor.jsonl") });
  cacheSessionPath(existing.id, existing.file);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), found(existing.file));
  const moved = join(dirname(existing.file), "renamed.jsonl");
  await fs.rename(existing.file, moved);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { hasOwner: () => true }), found(moved));
  assert.equal(await resolveSessionPath(existing.id), moved);
  const blank = SessionManager.create(f.cwd);
  await fs.writeFile(blank.getSessionFile(), JSON.stringify(blank.getHeader()) + "\n");
  assert.deepEqual(await resolveTarget(blank.getSessionId(), f.cwd), found(blank.getSessionFile()));
  await fs.unlink(moved);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), absent);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { hasOwner: () => true }), uncertain);
  let checks = 0;
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { hasOwner: () => ++checks === 2 }), uncertain);
  checks = 0;
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { hasOwner: async () => {
    if (++checks === 2) await sdkSession(f.cwd, { id: existing.id });
    return false;
  } }), uncertain, "a new file created during the final owner check invalidates absence");
  assert.equal((await resolveTarget(existing.id, f.cwd)).status, "found");
});

test("directory read failure, missing root, or unavailable project keep the binding; recovery discovers the same session", async t => {
  const f = await fixture(t);
  const existing = await sdkSession(f.cwd);
  const root = await captureTargetRoot();
  const readdir = fs.readdir;
  const mock = t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === dirname(existing.file)) throw fail("EACCES");
    return readdir(path, ...args);
  });
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  assert.deepEqual(await resolveTarget("missing-id", f.cwd), uncertain);
  mock.mock.restore();
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), found(existing.file));
  await fs.rename(f.root, `${f.root}-offline`);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  await fs.rename(`${f.root}-offline`, f.root);
  await fs.rename(f.cwd, `${f.cwd}-offline`);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  await fs.rename(`${f.cwd}-offline`, f.cwd);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { rootIdentity: root }), found(existing.file));
  await fs.rename(f.root, `${f.root}-old`);
  await fs.mkdir(f.root);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd, { rootIdentity: root }), uncertain);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
});

test("unreadable and malformed candidates, duplicate IDs across projects, side/subagents and project mismatch are indeterminate", async t => {
  const f = await fixture(t);
  const existing = await sdkSession(f.cwd);
  const original = await fs.readFile(existing.file, "utf8");
  const open = fs.open;
  const mock = t.mock.method(fs, "open", async (path, ...args) => {
    if (path === existing.file) throw fail("EACCES");
    return open(path, ...args);
  });
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  mock.mock.restore();
  await fs.writeFile(existing.file, original + '{"type":');
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  await fs.writeFile(existing.file, "{broken\n");
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  assert.deepEqual(await resolveTarget("unrelated-id", f.cwd), uncertain);
  await fs.writeFile(existing.file, original);
  const other = join(f.dir, "other");
  await fs.mkdir(other);
  assert.deepEqual(await resolveTarget(existing.id, other), uncertain);
  const duplicate = await sdkSession(other, { id: existing.id });
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  await fs.unlink(duplicate.file);
  for (const type of ["pi-web:side", "pi-web:subagent"]) {
    const hidden = await sdkSession(f.cwd, undefined, manager => manager.appendCustomEntry(type, {}));
    assert.deepEqual(await resolveTarget(hidden.id, f.cwd), uncertain);
  }
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), found(existing.file));
});

test("an enumeration race cannot become proof of absence; legacy lookup leaves the file untouched", async t => {
  const f = await fixture(t);
  const existing = await sdkSession(f.cwd);
  const realReaddir = fs.readdir;
  const mock = t.mock.method(fs, "readdir", async (path, ...args) => {
    const list = await realReaddir(path, ...args);
    if (path === dirname(existing.file)) await fs.unlink(existing.file);
    return list;
  });
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), uncertain);
  mock.mock.restore();
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), absent);
  const legacy = JSON.stringify({ type: "session", version: 1, id: existing.id, cwd: f.cwd, timestamp: new Date().toISOString() }) + "\n"
    + JSON.stringify({ type: "message", message: { role: "user", content: "old", timestamp: Date.now() }, timestamp: new Date().toISOString() }) + "\n";
  await fs.writeFile(existing.file, legacy);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), found(existing.file));
  assert.equal(await fs.readFile(existing.file, "utf8"), legacy);
});

test("true deletion creates one durable ordinary session; saved intent and new binding both reuse it", async t => {
  const f = await fixture(t);
  const existing = await sdkSession(f.cwd);
  await fs.unlink(existing.file);
  assert.deepEqual(await resolveTarget(existing.id, f.cwd), absent);
  await listAllSessions({ force: true }); // warm Web cache
  const intent = await intentFor(f);
  assert.deepEqual(await SessionManager.listAll(), []);
  const restored = JSON.parse(await fs.readFile(join(f.dir, "intent.json"), "utf8"));
  const result = await publishTarget(restored);
  const file = await assertOne(f, intent);
  assert.deepEqual(result, { sessionId: intent.sessionId, file });
  assert.equal(await resolveSessionPath(result.sessionId), file);
  assert.ok(getAdditionalAllowedRoots().has(f.cwd));
  assert.ok((await listAllSessions()).some(row => row.id === result.sessionId));
  assert.deepEqual(await publishTarget(restored), result);
  const manager = SessionManager.open(file);
  manager.appendSessionInfo("Renamed by user");
  manager.appendMessage({ role: "user", content: "subsequent message", timestamp: Date.now() });
  const before = await fs.readFile(file, "utf8");
  assert.deepEqual(await resolveTarget(result.sessionId, f.cwd), found(file));
  assert.deepEqual(await publishTarget(restored), result);
  assert.equal(await fs.readFile(file, "utf8"), before);
});

for (const phase of ["intent saved", "partial temporary file", "atomic link", "publication returned before binding commit"]) {
  test(`process exit after ${phase} recovers the identical reserved session`, async t => {
    const f = await fixture(t);
    let script;
    if (phase === "intent saved") {
      script = `const intent = await prepareTarget(${JSON.stringify(f.cwd)}, 'Service check', 'task-A', 3);
        await fs.writeFile(intentPath, JSON.stringify(intent)); process.exit(77);`;
    } else {
      await intentFor(f);
      const inject = phase === "partial temporary file" ? `
        const open = fs.open;
        fs.open = async (path, ...args) => {
          const handle = await open(path, ...args);
          if (String(path).endsWith('.tmp')) {
            handle.writeFile = async content => { await handle.write(content.slice(0, 30)); await handle.sync(); process.exit(77); };
          }
          return handle;
        };` : phase === "atomic link" ? `
        const link = fs.link;
        fs.link = async (...args) => { await link(...args); process.exit(77); };` : "";
      script = `const intent = JSON.parse(await fs.readFile(intentPath, 'utf8')); ${inject}
        await publishTarget(intent); process.exit(77);`;
    }
    const crashed = child(f, script);
    assert.equal(crashed.status, 77, crashed.stderr || String(crashed.error));
    const intent = JSON.parse(await fs.readFile(join(f.dir, "intent.json"), "utf8"));
    const visible = await SessionManager.listAll();
    assert.equal(visible.length, phase === "atomic link" || phase === "publication returned before binding commit" ? 1 : 0);
    const restarted = child(f, `const intent = JSON.parse(await fs.readFile(intentPath, 'utf8')); await publishTarget(intent);`);
    assert.equal(restarted.status, 0, restarted.stderr || String(restarted.error));
    await assertOne(f, intent);
    assert.deepEqual(await resolveTarget(intent.sessionId, f.cwd), found(join(f.root, intent.relativeFile)));
  });
}

test("publication failure retains the intent, refuses occupied destination and never overwrites a conflict", async t => {
  const f = await fixture(t);
  const intent = await intentFor(f);
  const file = join(f.root, intent.relativeFile);
  const link = fs.link;
  const mock = t.mock.method(fs, "link", async () => { throw fail("ENOSPC"); });
  await assert.rejects(publishTarget(intent), { code: "ENOSPC" });
  assert.deepEqual(await SessionManager.listAll(), []);
  mock.mock.restore();
  const conflict = "existing bytes\n";
  const race = t.mock.method(fs, "link", async (temp, destination) => {
    await fs.writeFile(destination, conflict, { flag: "wx" });
    return link(temp, destination);
  });
  await assert.rejects(publishTarget(intent));
  assert.equal(await fs.readFile(file, "utf8"), conflict);
  race.mock.restore();
  await assert.rejects(publishTarget(intent));
  assert.equal(await fs.readFile(file, "utf8"), conflict);
  await fs.unlink(file);
  await publishTarget(intent);
  await assertOne(f, intent);
});

test("a tampered intent, displaced reserved ID, or replaced root cannot create another session", async t => {
  const f = await fixture(t);
  const intent = await intentFor(f);
  await assert.rejects(publishTarget({ ...intent, relativeFile: "../escape.jsonl" }));
  await assert.rejects(publishTarget({ ...intent, generation: 4 }));
  const { file } = await publishTarget(intent);
  const moved = join(dirname(file), "different-name.jsonl");
  await fs.rename(file, moved);
  await assert.rejects(publishTarget(intent));
  assert.equal(await fs.readFile(moved, "utf8"), intent.content);
  await fs.rename(f.root, `${f.root}-old`);
  await fs.mkdir(f.root);
  const restarted = child(f, `const intent = JSON.parse(await fs.readFile(intentPath, 'utf8')); await publishTarget(intent);`);
  assert.notEqual(restarted.status, 0);
  assert.deepEqual(await fs.readdir(f.root), []);
});
