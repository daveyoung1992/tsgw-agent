import { realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { listenPrivate } from "./socket";

function respond(res: ServerResponse, status: number, body: object = {}) {
  if (res.destroyed || res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
  res.end(json);
}

function handler(configured: string | undefined, startup: Promise<void>) {
  const cwd = configured && isAbsolute(configured) && resolve(configured) === configured ? configured : undefined;
  const runtime = import("./status");
  let ready = false;
  void Promise.all([startup, runtime]).then(() => { ready = true; }, () => {});
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "GET") return respond(res, 405);
    const { headers, url = "" } = req;
    if (headers["transfer-encoding"] !== undefined || headers.upgrade !== undefined ||
        (headers["content-length"] !== undefined && headers["content-length"] !== "0")) return respond(res, 400);
    // Match the raw request target. Never normalize absolute URLs, dot segments or escaped paths.
    if (url === "/health/live") return respond(res, 200, { live: true });
    if (url === "/health/ready") {
      if (!ready) return respond(res, 503);
      return respond(res, 200, { ready: true });
    }
    if (url === "/health/idle") return respond(res, 200, (await runtime).idle());
    if (url === "/health/version") return respond(res, 200, await (await runtime).version());
    const match = /^\/health\/(components|capabilities)(?:\?cwd=([^&#?]+))?$/.exec(url);
    if (!match || (match[1] === "capabilities" && !match[2])) return respond(res, 404);
    if (!cwd) return respond(res, 503);
    if (match[2]) {
      let requested: string;
      try { requested = decodeURIComponent(match[2].replace(/\+/g, " ")); }
      catch { return respond(res, 400); }
      if (requested !== cwd) return respond(res, 403);
    }
    if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) return respond(res, 503);
    const status = await runtime;
    return respond(res, 200, await (match[1] === "components" ? status.components(cwd) : status.capabilities(cwd)));
  };
}

const key = Symbol.for("pi-web:health-socket");
type Service = { started: Promise<void>; stop: () => void };
const host = globalThis as typeof globalThis & { [key]?: Service };

/** One listener per Node process, including repeated instrumentation registration. */
export function startHealthSocket(startup: Promise<void>): Promise<void> {
  const path = process.env.PI_WEB_HEALTH_SOCKET;
  if (!path) return Promise.resolve();
  if (host[key]) return host[key].started;
  const handle = handler(process.env.PI_WEB_HEALTH_CWD, startup);
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    void handle(req, res).catch(() => respond(res, 503));
  });
  server.maxRequestsPerSocket = 1;
  server.maxConnections = 16;
  server.setTimeout(10_000);
  server.on("checkContinue", (_, res) => respond(res, 417));
  server.on("checkExpectation", (_, res) => respond(res, 417));
  server.on("clientError", (_, socket) => socket.destroy());
  let close: (() => void) | undefined;
  const signals = ["exit", "SIGINT", "SIGTERM"] as const;
  function stop() {
    for (const signal of signals) process.off(signal, stop);
    if (host[key] === service) delete host[key];
    close?.();
  }
  const started = listenPrivate(server, path).then(dispose => {
    if (host[key] !== service) return dispose();
    close = dispose;
    server.on("error", stop);
  }).catch(error => { stop(); throw error; });
  const service = { started, stop };
  host[key] = service;
  for (const signal of signals) process.once(signal, stop);
  return started;
}

export function stopHealthSocket() {
  host[key]?.stop();
}
