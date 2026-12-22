import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { Input } from "./server";
export const actions = new Set(["list", "health", "get", "history", "create", "update", "pause", "resume", "remove", "runNow", "preview", "rebind", "resolveDelivery"]);
export function attachCron(bus: EventBus, current: () => { sessionId: string; cwd: string } | undefined,
  call: (action: string, input: Input, source: Input) => Promise<unknown>) {
  return bus.on("pi-web.cron-control.v1", (value: unknown) => {
    const req = value as { sessionId?: string; accept?: (fn: (action: string, input: Input) => Promise<unknown>) => void };
    const session = current();
    if (!session || req?.sessionId !== session.sessionId || typeof req.accept !== "function") return;
    req.accept(async (action, input) => {
      if (!actions.has(action) || current()?.sessionId !== session.sessionId) throw new Error("Cron control unavailable");
      return call(action, input, session);
    });
  });
}
