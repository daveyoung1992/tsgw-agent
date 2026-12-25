import { validateWebAuthConfig } from "@/tsgw/oidc";
import { configureHttpDispatcherFromSettings } from "@/lib/http-dispatcher";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { applyCodemodeWorkerDefault } from "@/lib/codemode-workers";
import { exitWithLauncher, ignoreClosedOutput } from "@/lib/server-process";
import { mergeCorsAllowedHosts } from "@/tsgw/cors";

export function registerNodeInstrumentation(): void {
  // Before anything else: a dead stdout or stderr must not become an
  // uncaughtException loop, and a server whose launcher is gone shuts down.
  ignoreClosedOutput();
  exitWithLauncher();
  validateWebAuthConfig();
  mergeCorsAllowedHosts();

  // Before any session can run a codemode script (lib/codemode-workers.ts).
  applyCodemodeWorkerDefault();

  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  configureHttpDispatcherFromSettings();

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => closeAllAgentEventStreams();
  void import("@/tsgw/cron/server").then(({ startConfiguredCron, stopCron }) => {
    startConfiguredCron();
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void stopCron().catch(() => {}); });
  }).catch(() => console.error("[pi-web] Cron initialization unavailable"));
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). Start that import now, unawaited so register() stays fast:
  // the launcher opens the browser only once the first page is served, after
  // it (bin/browser-opener.js), and the routes reuse Node's cached module.
  // A failure is left for the routes' own import to report.
  import("@earendil-works/pi-coding-agent").catch(() => {});
  const startup = import("@/lib/rpc-manager").then(({ initializeWakeups }) => initializeWakeups().ready());
  void startup.catch(error => console.error("[pi-web] Wakeup restoration failed", error));
  if (process.env.PI_WEB_HEALTH_SOCKET) {
    void import("@/tsgw/health").then(({ startHealthSocket }) => startHealthSocket(startup))
      .catch(() => console.error("[pi-web] Health socket unavailable"));
  }
}
