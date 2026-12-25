import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } });
const { startHealthSocket, stopHealthSocket } = await jiti.import("./index.ts");
const { listenPrivate } = await jiti.import("./socket.ts");
const unix = { skip: process.platform === "win32" };
const version = "1.2.3-dev.1";

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ph-")));
  const cwd = join(home, "project + 目录");
  const agent = join(home, ".pi/agent");
  const path = join(home, "run/h.sock");
  mkdirSync(agent, { recursive: true });
  mkdirSync(cwd);
  const old = { ...process.env };
  Object.assign(process.env, {
    HOME: home, PI_CODING_AGENT_DIR: agent, PI_WEB_SKIP_VERSION_CHECK: "1", NEXT_PUBLIC_APP_VERSION: version,
    PI_WEB_HEALTH_SOCKET: path, PI_WEB_HEALTH_CWD: cwd,
  });
  t.after(() => {
    stopHealthSocket();
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    rmSync(home, { recursive: true, force: true });
  });
  function get(target, status = 200, options = {}) {
    return new Promise((resolve, reject) => {
      request({ socketPath: path, path: target, agent: false, signal: AbortSignal.timeout(8000), ...options }, async res => {
        try {
          assert.equal(res.statusCode, status, target);
          let text = "";
          for await (const chunk of res) text += chunk;
          const data = text ? JSON.parse(text) : {};
          if (status !== 200) assert.deepEqual(data, {});
          resolve(data);
        } catch (error) { reject(error); }
      }).on("error", reject).end();
    });
  }
  return { home, agent, cwd, path, get, query: "?cwd=" + encodeURIComponent(cwd) };
}

test("opt-in, startup readiness, repeated registration and shutdown", unix, async t => {
  const { path, get } = fixture(t);
  delete process.env.PI_WEB_HEALTH_SOCKET;
  await startHealthSocket(Promise.resolve());
  assert(!existsSync(path));
  process.env.PI_WEB_HEALTH_SOCKET = path;
  let ready;
  const startup = new Promise(resolve => { ready = resolve; });
  await Promise.all([startHealthSocket(startup), startHealthSocket(startup)]);
  assert.equal(lstatSync(dirname(path)).mode & 0o7777, 0o700);
  assert.equal(lstatSync(path).mode & 0o7777, 0o600);
  assert(lstatSync(path).isSocket());
  assert.deepEqual(await get("/health/live"), { live: true });
  await get("/health/ready", 503);
  ready();
  assert.deepEqual(await get("/health/ready"), { ready: true });
  assert.deepEqual(await get("/health/version"), { currentVersion: version, updateAvailable: false, releaseUrl: "" });
  stopHealthSocket();
  assert(!existsSync(path));
  await startHealthSocket(Promise.reject(new Error("private startup failure")));
  await get("/health/ready", 503);
  assert.equal((await get("/health/idle")).idle, true);
});

test("Node instrumentation starts the socket without a browser and closes it on SIGTERM", { ...unix, timeout: 20000 }, async t => {
  const { home, agent, cwd, path, get } = fixture(t);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createJiti } from "jiti";
    const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
    const { registerNodeInstrumentation } = await jiti.import("./instrumentation-node.ts");
    registerNodeInstrumentation();
    // Stand in for Next's own listener, which keeps the host running.
    const keepAlive = setInterval(() => {}, 1000);
    process.once("SIGTERM", () => clearInterval(keepAlive));
  `], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent,
      PI_WEB_HEALTH_SOCKET: path, PI_WEB_HEALTH_CWD: cwd },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  try {
    const until = Date.now() + 12000;
    while (!existsSync(path) && child.exitCode === null && Date.now() < until) await delay(25);
    assert(existsSync(path));
    assert.deepEqual(await get("/health/live"), { live: true });
    assert.deepEqual(await get("/health/idle"), { idle: true, runningSessions: 0, awaitingInput: 0, activeTerminals: 0 });
    child.kill("SIGTERM");
    await closed;
    assert(!existsSync(path));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("fixed bodyless GET targets, exact configured cwd only", unix, async t => {
  const { get, query, cwd } = fixture(t);
  await startHealthSocket(Promise.resolve());
  for (const method of ["HEAD", "PUT", "POST", "PATCH", "DELETE", "OPTIONS"]) {
    await get("/health/live", 405, { method });
  }
  for (const path of ["/api/sessions", "/api/plugins", "/health", "/api/../health/live", "//health/live", "/health/%6cive",
    "http://localhost/health/live", "/health/idle?x=1", "/health/capabilities", "/health/components?cwd=", "/health/components" + query + "&cwd=/"]) {
    await get(path, 404);
  }
  await get("/health/live", 400, { headers: { "Content-Length": "8192" } });
  await get("/health/live", 400, { headers: { "Transfer-Encoding": "chunked" } });
  await get("/health/live", 417, { headers: { Expect: "100-continue", "Content-Length": "10" } });
  for (const name of ["components", "capabilities"]) {
    await get(`/health/${name}?cwd=%ff`, 400);
    for (const value of ["/", ".", cwd + "/.", cwd + "\0"]) await get(`/health/${name}?cwd=` + encodeURIComponent(value), 403);
  }
  for (const value of ["relative", ""]) {
    stopHealthSocket();
    process.env.PI_WEB_HEALTH_CWD = value;
    await startHealthSocket(Promise.resolve());
    await get("/health/components", 503);
    await get("/health/capabilities" + query, 503);
  }
});

test("idle reads only registry state, unions debug and summary, counts detached terminals", unix, async t => {
  const { get } = fixture(t);
  await startHealthSocket(Promise.resolve());
  t.after(() => { delete globalThis.__piSessions; delete globalThis.__piWebTerminals; });
  const state = (runningSessions, awaitingInput, activeTerminals) => ({
    runningSessions, awaitingInput, activeTerminals, idle: !(runningSessions || awaitingInput || activeTerminals),
  });
  assert.deepEqual(await get("/health/idle"), state(0, 0, 0));
  assert.equal(globalThis.__piSessions, undefined);
  assert.equal(globalThis.__piWebTerminals, undefined);
  function wrapper(running, debug, waiting = false) {
    return { isRunning: () => running, isAwaitingInput: () => waiting, getDebugSnapshot: () => ({ run: { running: debug } }) };
  }
  const sessions = globalThis.__piSessions = new Map([["only-debug", wrapper(false, true)]]);
  assert.deepEqual(await get("/health/idle"), state(1, 0, 0));
  sessions.set("both", wrapper(true, true, true));
  sessions.set("summary", wrapper(true, false));
  globalThis.__piWebTerminals = new Map([["detached", {}], ["done", { exited: true }]]);
  assert.deepEqual(await get("/health/idle"), state(3, 1, 1));
  sessions.clear();
  assert.deepEqual(await get("/health/idle"), state(0, 0, 1));
  sessions.set("bad", { isRunning() { throw new Error("private"); } });
  await get("/health/idle", 503);
});

test("real installed resources and profiles, no installs, extension execution or content disclosure", unix, async t => {
  const { agent, cwd, get, query } = fixture(t);
  const write = (file, text) => {
    mkdirSync(dirname(join(agent, file)), { recursive: true });
    writeFileSync(join(agent, file), text);
  };
  const marker = "private-content";
  write("agents/settings.json", JSON.stringify({ builtInEnabled: true, disabledBuiltIns: ["plan"] }));
  write("agents/debug.md", `---\nname: debug\ntools: read, grep\nmodel: ${marker}\ndescription: ${marker}\n---\n${marker}`);
  write("extensions/codex-mcp-guard.ts", `throw Error('${marker}')`);
  const pkg = "npm/node_modules/@example/router";
  write(`${pkg}/package.json`, JSON.stringify({ name: "@example/router", version: "1.2.3", description: marker, pi: { extensions: ["index.ts"], skills: ["skills"] } }));
  write(`${pkg}/index.ts`, `throw Error('${marker}')`);
  write(`${pkg}/skills/toolkit-orchestration/SKILL.md`, `---\nname: toolkit-orchestration\ndescription: ${marker}\n---\n${marker}`);
  write("settings.json", JSON.stringify({ packages: ["npm:@example/router@1.2.3", join(agent, marker)] }));
  mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi/agents", marker + ".md"), marker);
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: ["npm:untrusted"] }));
  const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
  const install = t.mock.method(DefaultPackageManager.prototype, "installParsedSource", () => { throw Error(marker); });
  await startHealthSocket(Promise.resolve());
  const report = await get("/health/components");
  assert.deepEqual(await get("/health/components" + query), report);
  assert.deepEqual(Object.keys(report).sort(), ["diagnostics", "packages", "standaloneExtensions"]);
  assert.deepEqual(report.packages[0], { packageName: "@example/router", version: "1.2.3", source: "npm:@example/router", counts: { extensions: 1 }, status: "loaded" });
  assert.equal(report.packages.length, 2);
  assert.equal(report.packages[1].source, null);
  assert.deepEqual(report.diagnostics, [{}]);
  assert(report.standaloneExtensions.some(x => x.name === "codex-mcp-guard" && x.enabled));
  const result = await get("/health/capabilities" + query);
  assert.deepEqual(result.settings, { enabled: true });
  assert.deepEqual(result.skills, { skills: [{ name: "toolkit-orchestration" }], diagnostics: [] });
  assert.equal(result.profiles.profiles.find(p => p.name === "plan").enabled, false);
  const row = result.profiles.profiles.find(p => p.name === "debug");
  assert.deepEqual(row.tools, ["read", "grep"]);
  assert(row.model);
  const json = JSON.stringify({ report, result });
  for (const text of [marker, agent, cwd, "description", "filePath", "systemPrompt", "installedPath", "resources"]) assert(!json.includes(text), text);
  write("skills/invalid/SKILL.md", `---\nname: invalid\n---\n${marker}`);
  const invalid = await get("/health/capabilities" + query);
  assert(invalid.skills.diagnostics.length > 0);
  assert(invalid.skills.diagnostics.every(d => Object.keys(d).length === 0));
  write("settings.json", JSON.stringify({ packages: ["npm:absent-xyz"] }));
  await get("/health/capabilities" + query);
  assert.equal(install.mock.callCount(), 0);
});

test("never replace unsafe paths, active listeners, or successors on shutdown", unix, async t => {
  const { home, path, get } = fixture(t);
  const dir = join(home, "run");
  const start = () => startHealthSocket(Promise.resolve());
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  await assert.rejects(start);
  chmodSync(dir, 0o700);
  const file = join(dir, "keep");
  writeFileSync(file, "safe");
  symlinkSync(file, path);
  await assert.rejects(start);
  assert(lstatSync(path).isSymbolicLink());
  unlinkSync(path);
  for (const invalid of [file, "12345", join(dir, "长".repeat(50))]) {
    process.env.PI_WEB_HEALTH_SOCKET = invalid;
    await assert.rejects(start);
  }
  assert.equal(readFileSync(file, "utf8"), "safe");
  symlinkSync(dir, join(home, "alias"));
  process.env.PI_WEB_HEALTH_SOCKET = join(home, "alias", "h.sock");
  await assert.rejects(start);
  process.env.PI_WEB_HEALTH_SOCKET = path;
  await start();
  await assert.rejects(listenPrivate(createServer(), path));
  assert.deepEqual(await get("/health/live"), { live: true });
  unlinkSync(path);
  writeFileSync(path, "successor");
  stopHealthSocket();
  assert.equal(readFileSync(path, "utf8"), "successor");
});

test("a crashed socket can be reclaimed once under contention", unix, async t => {
  const { home, path, get } = fixture(t);
  mkdirSync(join(home, "run"), { mode: 0o700 });
  const crash = spawnSync(process.execPath, ["-e", `require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))`, path]);
  assert.equal(crash.signal, "SIGKILL");
  assert(lstatSync(path).isSocket());
  const contenders = [createServer(), createServer()];
  for (const server of contenders) server.on("request", (_, res) => res.end("{}"));
  const results = await Promise.allSettled(contenders.map(server => listenPrivate(server, path)));
  const owners = results.filter(r => r.status === "fulfilled");
  assert.equal(owners.length, 1);
  await get("/health/live");
  const server = contenders[results.indexOf(owners[0])];
  const closed = once(server, "close");
  owners[0].value();
  await closed;
  assert(!existsSync(path));
});
