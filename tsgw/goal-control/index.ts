import { AgentSession, type EventBus, type SessionManager } from "@earendil-works/pi-coding-agent";
import { goalPanel, type GoalPanelEvent, type GoalPanelProvider } from "./panel";
import { attemptBinding, type BindAttempts } from "./attempts";
import { emptyChildUsage, type ChildUsage } from "./child-usage";
export { createChildUsageReader, type ChildUsage } from "./child-usage";
export type { GoalPanelEvent, GoalPanelProvider, GoalView } from "./panel";
export { goalDrafts } from "./drafts";

export const GOAL_CONTROL_CHANNEL = "pi-web.goal-control.v1";

type StopListener = () => void;
export interface GoalControl {
  activeInput(): boolean;
  hasChildren(): boolean;
  childCount?(): number;
  /** Built-in Agent runs dispatched on this branch since the Goal began (Unix ms, inclusive). */
  childUsage?(sinceMs: number): ChildUsage;
  registerPanel?(provider: GoalPanelProvider): () => void;
  subscribeStop(listener: StopListener): () => void;
  readonly bindAttempts?: BindAttempts;
  enter?: () => () => void;
  stopAndRecall?: () => Promise<void>;
}

type Request = { sessionId: string; accept(control: GoalControl): void };

/** One listener on the wrapper's own bus. Only a plugin handshake creates a control. */
export function attachGoalControl(
  bus: Pick<EventBus, "on">,
  session: { readonly sessionId: string; readonly sessionManager: SessionManager },
  state: Pick<GoalControl, "activeInput" | "hasChildren" | "childCount" | "childUsage" | "enter" | "stopAndRecall">,
  publish: (event: GoalPanelEvent) => void,
) {
  const panel = goalPanel(session.sessionManager, publish);
  const attempts = session instanceof AgentSession ? attemptBinding(session) : undefined;
  const listeners = new Set<StopListener>();
  let control: GoalControl | undefined;
  let stopping = false;
  let closed = false;
  let reloading = false;
  let preparing = false;

  function createControl(): GoalControl {
    const stale = () => control !== result || closed;
    const bind: BindAttempts = (permit) => {
      if (stale() || stopping || !attempts) throw new Error("Goal control unavailable");
      return attempts.bind(permit);
    };
    const result: GoalControl = Object.freeze({
      activeInput: () => stale() || stopping || preparing || state.activeInput(),
      hasChildren: () => stale() || state.hasChildren(),
      childCount: () => stale() ? 0 : state.childCount?.() ?? Number(state.hasChildren()),
      childUsage(sinceMs: number) {
        if (stale() || !Number.isSafeInteger(sinceMs) || sinceMs < 0) return emptyChildUsage(true);
        try {
          return state.childUsage?.(sinceMs) ?? emptyChildUsage(true);
        } catch {
          return emptyChildUsage(true);
        }
      },
      registerPanel(provider: GoalPanelProvider) {
        if (stale() || stopping) throw new Error("Goal control unavailable");
        return panel.register(provider);
      },
      ...(state.enter && state.stopAndRecall ? {
        enter() {
          if (stale() || stopping) throw new Error("Goal session closed");
          return state.enter!();
        },
        async stopAndRecall() {
          if (stale() || stopping) throw new Error("Goal session closed");
          await state.stopAndRecall!();
        },
      } : {}),
      subscribeStop(listener: StopListener) {
        if (stale() || stopping || typeof listener !== "function") throw new Error("Goal control unavailable");
        const subscription = () => listener();
        listeners.add(subscription);
        return () => { listeners.delete(subscription); };
      },
      get bindAttempts() {
        return !stale() && !stopping && attempts?.available() ? bind : undefined;
      },
    });
    return result;
  }

  const detach = bus.on(GOAL_CONTROL_CHANNEL, (data) => {
    const request = data as Partial<Request> | null;
    if (closed || reloading || stopping || request?.sessionId !== session.sessionId || typeof request.accept !== "function") return;
    request.accept(control ??= createControl());
  });

  function stop() {
    if (!control || stopping) return;
    stopping = true;
    try {
      attempts?.revoke();
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A failing plugin must never interrupt native Stop or another listener.
          console.warn("[pi-web] Goal stop listener failed");
        }
      }
    } finally {
      stopping = false;
    }
  }

  function reset() {
    stop();
    control = undefined;
    panel.reset();
    listeners.clear();
  }

  return {
    panel,
    activeInput: () => control?.activeInput() ?? true,
    // Wrapper admission serializes SDK preflight, including a parked delivery.
    // A running prompt no longer owns this flag once accepted.
    setPreparing(value: boolean) { preparing = value; },
    stop,
    beforeReload() {
      reloading = true;
      reset();
    },
    beforeSessionStart() {
      attempts?.reloaded();
      reloading = false;
    },
    close() {
      if (closed) return;
      closed = true;
      detach();
      reset();
    },
  };
}
