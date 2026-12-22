import { randomUUID } from "node:crypto";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { refusal } from "../../lib/errors";

export interface GoalView {
  id: string;
  revision: number;
  objective: string;
  status: "active" | "paused" | "blocked" | "budget_limited" | "complete";
  reason: string;
  progress: string;
  result: string;
  elapsedMs: number;
  items: Array<{ id: string; title: string; done: boolean; percent: number | null }>;
  percent: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  children: number;
}

export type GoalVerb = "pause" | "resume" | "clear" | "update";
export interface GoalPanelProvider {
  read(): GoalView | null;
  action(verb: GoalVerb, id: string, revision: number, objective?: string): Promise<void>;
}

export type GoalPanelEvent = { type: "goal_panel"; binding: string; goal: GoalView | null };

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const percent = (n: unknown) => n === null || (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100);
const text = (s: unknown, max = 4000): s is string => typeof s === "string" && s.length <= max;
const identifier = (s: unknown): s is string => text(s, 256) && !!s.trim() && !/[\s\p{Cc}]/u.test(s);
const objectiveText = (s: unknown): s is string => text(s) && !!s.trim();

// Only the display fields cross the wire. Never serialize a provider's object or its toJSON.
function project(view: GoalView | null): GoalView | null {
  if (!view) return null;
  const { id, revision, objective, status, reason, progress, result, elapsedMs, items, percent: total,
    inputTokens, outputTokens, children } = view;
  if (!identifier(id) || !count(revision) || !objectiveText(objective)
    || !["active", "paused", "blocked", "budget_limited", "complete"].includes(status)
    || !text(reason) || !text(progress) || !text(result) || !count(elapsedMs)
    || !percent(total) || !(inputTokens === null || count(inputTokens)) || !(outputTokens === null || count(outputTokens))
    || !count(children) || !Array.isArray(items) || items.length > 32) return null;
  const rows: GoalView["items"] = [];
  const ids = new Set<string>();
  for (const { id, title, done, percent: value } of items) {
    if (!identifier(id) || id.length > 64 || ids.has(id) || !text(title, 240) || !title.trim()
      || typeof done !== "boolean" || !percent(value)) return null;
    ids.add(id);
    rows.push({ id, title, done, percent: value });
  }
  return { id, revision, objective, status, reason, progress, result, elapsedMs, items: rows,
    percent: total, inputTokens, outputTokens, children };
}

function parseAction(command: Record<string, unknown>) {
  const { verb, id, revision, objective, binding } = command;
  if ((verb !== "pause" && verb !== "resume" && verb !== "clear" && verb !== "update")
    || !identifier(id) || !count(revision) || !identifier(binding)
    || (verb === "update" ? !objectiveText(objective) : objective !== undefined)
    || Object.keys(command).some(key => !["type", "verb", "id", "revision", "objective", "binding"].includes(key))) {
    throw refusal("Invalid Goal action", 400);
  }
  return { verb, id, revision, binding, objective: typeof objective === "string" ? objective.trim() : undefined } as const;
}

export function goalPanel(manager: SessionManager, publish: (event: GoalPanelEvent) => void) {
  let current: { provider: GoalPanelProvider; binding: string; leaf: string | null } | undefined;
  let navigating = 0;
  let busy = false;
  let scheduled = false;

  function snapshot(): GoalPanelEvent | undefined {
    const entry = current;
    if (!entry || navigating) return;
    let goal = null;
    try {
      // Normal appends during a run must not invalidate Pause. A move off the observed
      // branch must, even when both leaves inherited the very same Goal revision.
      const leaf = manager.getLeafId();
      if (entry.leaf !== leaf) {
        let cursor = leaf;
        const seen = new Set<string>();
        while (cursor && cursor !== entry.leaf) {
          if (seen.has(cursor)) throw new Error("Cyclic session branch");
          seen.add(cursor);
          cursor = manager.getEntry(cursor)?.parentId ?? null;
        }
        if (cursor !== entry.leaf) entry.binding = randomUUID();
        entry.leaf = leaf;
      }
      goal = project(entry.provider.read());
    } catch {
      // A broken or stale extension cannot break the event stream or disclose its error.
    }
    if (entry === current) return { type: "goal_panel", binding: entry.binding, goal };
  }

  function refresh() {
    if (scheduled || !current || navigating) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const event = snapshot();
      if (event) publish(event);
    });
  }

  function reset() {
    if (!current) return;
    const { binding } = current;
    current = undefined;
    publish({ type: "goal_panel", binding, goal: null });
  }

  return {
    snapshot, refresh, reset,
    get busy() { return busy; },
    register(provider: GoalPanelProvider) {
      if (typeof provider?.read !== "function" || typeof provider.action !== "function" || current) {
        throw new Error("Goal panel unavailable");
      }
      const entry = { provider, binding: randomUUID(), leaf: manager.getLeafId() };
      current = entry;
      refresh();
      return () => { if (current === entry) reset(); };
    },
    beginNavigation() {
      if (busy) throw refusal("A Goal action is in progress", 409);
      navigating++;
      if (current) {
        current.binding = randomUUID();
        publish({ type: "goal_panel", binding: current.binding, goal: null });
      }
      return () => { navigating--; refresh(); };
    },
    async action(command: Record<string, unknown>, beforeDispatch: () => void) {
      const { verb, id, revision, binding, objective } = parseAction(command);
      const event = snapshot();
      if (!current || busy || event?.binding !== binding || event.goal?.id !== id || event.goal.revision !== revision) {
        refresh();
        throw refusal("Goal changed or unavailable", 409);
      }
      beforeDispatch();
      busy = true;
      try {
        await current.provider.action(verb, id, revision, objective);
      } catch {
        throw refusal("Goal action refused", 409);
      } finally {
        busy = false;
        refresh();
      }
    },
  };
}
