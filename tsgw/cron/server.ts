import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import lockfile from "proper-lockfile";
import { reserveWriter } from "./writer";

export type Input = Record<string, unknown>;
type Call = (action: string, input?: Input, source?: Input) => Promise<unknown>;
type Service = { call: Call; stop(): void };
type Host = { call: Call; close(): Promise<void> };
const root = globalThis as typeof globalThis & {
  __cronOwner?: Promise<Host>;
  __cronWatch?: NodeJS.Timeout;
  __cronAlert?: string;
  __cronShutdown?: boolean;
};
const socket = (dir: string) => join(dir, "integrations", "cron", "control.sock");
const status = (error: unknown) => Number((error as {status?: number})?.status) || 503;
const failure = (code = 503) => Object.assign(new Error("Cron unavailable"), { status: code });
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

export function forward(dir: string, action: string, input?: Input, source?: Input): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket(dir), path: "/", method: "POST", agent: false }, res => {
      let data = "";
      res.setEncoding("utf8").on("data", chunk => { data += chunk; }).on("error", reject).on("end", () => {
        try { if (res.statusCode === 200) resolve(JSON.parse(data)); else reject(failure(res.statusCode)); }
        catch { reject(failure()); }
      });
    });
    req.setTimeout(35000, () => req.destroy(failure()));
    req.on("error", () => reject(failure()));
    req.end(JSON.stringify({ action, input, source }));
  });
}

async function start(dir: string): Promise<Host> {
  const config = join(dir, "pi-toolkit-cron.json");
  if (!existsSync(config)) throw failure();
  const cfg = lstatSync(config);
  if (!cfg.isFile() || cfg.uid !== process.getuid?.() || (cfg.mode & 0o7777) !== 0o600 || cfg.size > 262144 || json(config).enabled !== true) throw failure();
  const name = "@youngwawapro/pi-agent-router";
  const pkg = join(realpathSync(dir), "npm/node_modules", name);
  if (realpathSync(pkg) !== pkg) throw failure();
  const manifest = json(join(pkg, "package.json"));
  const registrations = json(join(dir, "settings.json")).packages.filter((p: unknown) =>
    typeof p === "string" && p.startsWith("npm:" + name + "@"));
  if (manifest.name !== name || registrations.length !== 1 || registrations[0] !== "npm:" + name + "@" + manifest.version) throw failure();
  const entry = join(pkg, "src/core/cron/server.js");
  if (realpathSync(entry) !== entry || !manifest.files.includes("src/core/cron/server.js")) throw failure();
  const router = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(entry).href);
  if (router.protocol !== 1) throw failure();
  const state = join(dir, "integrations", "cron");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (realpathSync(state) !== join(realpathSync(dir), "integrations", "cron") || lstatSync(state).uid !== process.getuid?.()) throw failure();
  chmodSync(state, 0o700);
  // A missing sessions tree after first use can indicate a lost mount.
  if (!existsSync(join(state, "state.json"))) mkdirSync(join(dir, "sessions"), { recursive: true, mode: 0o700 });
  let owner = true;
  let service: Service | undefined;
  const call: Call = async (...args) => {
    if (!ownsLock() || !service) throw failure();
    return service.call(...args);
  };
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const part of req.setEncoding("utf8")) {
        body += part;
        if (body.length > 65536) throw failure(413);
      }
      const { action, input, source } = JSON.parse(body);
      res.end(JSON.stringify(await call(action, input, source)));
    } catch (e) { res.writeHead(status(e)).end("{}"); }
  });
  let unlock: () => Promise<void>;
  let releaseWriter: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  try {
    unlock = await lockfile.lock(state, { retries: 0, onCompromised() {
      report("ownership lost");
      void close(false).then(() => { delete root.__cronOwner; }, () => report("drain failed"));
    } });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ELOCKED") throw e;
    return { call: async (...args) => {
      try { return await forward(dir, ...args); }
      catch (e) { if (status(e) === 503) delete root.__cronOwner; throw e; }
    }, async close() {} };
  }
  const held = lstatSync(state + ".lock", { bigint: true });
  function ownsLock() {
    if (!owner) return false;
    try {
      const now = lstatSync(state + ".lock", { bigint: true });
      return now.isDirectory() && now.dev === held.dev && now.ino === held.ino && now.birthtimeNs === held.birthtimeNs;
    } catch { return false; }
  }
  function close(normal = true) {
    return closing ??= drain(normal && ownsLock());
  }
  async function drain(releaseLock: boolean) {
    owner = false;
    service?.stop();
    // Never hand the socket to a successor while SDK sends are still in flight.
    while (service && (await service.call("drainStatus") as {busy:number}).busy) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    releaseWriter?.();
    if (releaseLock) await unlock();
  }
  try {
    releaseWriter = reserveWriter(state);
    const [{ createAdapter }, notices, { cronSessions }, { pendingSubmissions }] = await Promise.all([
      import("./adapter"), import("./notices"), import("../../lib/rpc-manager"), import("./delivery"),
    ]);
    if (!ownsLock()) throw failure();
    const capabilities = {
      adapter: createAdapter(cronSessions()), notices, pendingSubmissions, ownsLock,
      getPackageDir,
      async projectPaths() {
        const { listSessionSummaries } = await import("../../lib/session-reader");
        const sessions = await listSessionSummaries();
        return [...new Set(sessions.filter(s => s.relation?.kind !== "subagent").map(s => s.cwd).filter(Boolean))];
      },
      async runAgent(input: Parameters<typeof import("./agent").runAgent>[0], signal: AbortSignal) {
        const { runAgent } = await import("./agent");
        return runAgent(input, signal);
      },
    };
    service = router.startCron({ agentDir: dir, createEngine: router.createEngine, capabilities });
    if (!ownsLock()) throw failure();
    if (existsSync(socket(dir)) && !lstatSync(socket(dir)).isSocket()) throw failure();
    rmSync(socket(dir), { force: true });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket(dir), resolve));
    if (!ownsLock()) throw failure();
    chmodSync(socket(dir), 0o600);
    server.unref();
    return { call, close };
  } catch (e) { await close(); throw e; }
}

export function initializeCron() {
  if (root.__cronShutdown) return Promise.reject(failure());
  const dir = getAgentDir();
  return root.__cronOwner ??= start(dir).catch(error => { delete root.__cronOwner; throw error; });
}
function report(reason: string) {
  if (reason !== root.__cronAlert && reason) console.error("[pi-web] Cron:", reason);
  root.__cronAlert = reason;
}
function configured() {
  const path = join(getAgentDir(), "pi-toolkit-cron.json");
  try { return existsSync(path) && json(path).enabled !== false; }
  catch { return true; }
}
async function monitor() {
  if (!root.__cronOwner && !configured()) return;
  try {
    const host = await initializeCron();
    const health = await host.call("health") as { error?: string; heartbeat: number; maintenance?: string };
    const config = join(getAgentDir(), "pi-toolkit-cron.json");
    if (!health.maintenance && existsSync(config) && json(config).enabled === false) {
      // The engine rejects new work immediately on reload. Release its socket
      // once in-flight work has settled so disabled instances can update.
      const state = await host.call("drainStatus") as { busy: number; maintenance?: string };
      if (!state.busy && !state.maintenance) {
        await host.close();
        delete root.__cronOwner;
        report("");
      }
      return;
    }
    const stale = Date.now() - health.heartbeat > 90_000;
    report(health.error || (stale ? "heartbeat lost" : ""));
  } catch { report("owner unavailable"); }
}
export function startConfiguredCron() {
  if (root.__cronWatch) return;
  root.__cronShutdown = false;
  void monitor();
  root.__cronWatch = setInterval(() => { void monitor(); }, 30_000);
  root.__cronWatch.unref();
}
export async function stopCron() {
  root.__cronShutdown = true;
  clearInterval(root.__cronWatch);
  delete root.__cronWatch;
  await (await root.__cronOwner)?.close();
}
export const cronCall: Call = async (...args) => {
  try {
    const value = await (await initializeCron()).call(...args);
    if (args[0] === "list" && root.__cronAlert && typeof value === "object" && value) {
      const data = value as { health?: {error?: string} };
      return { ...data, health: { ...data.health, error: data.health?.error || root.__cronAlert } };
    }
    return value;
  } catch (error) {
    if (args[0] === "list" && configured() && status(error) === 503) {
      return { health: { error: "owner unavailable" }, tasks: [], projects: [], pending: [], gaps: [], unread: [] };
    }
    throw error;
  }
};
