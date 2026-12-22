"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { sendAgentCommand } from "../../lib/agent-client";
import type { GoalPanelEvent, GoalVerb, GoalView } from "./panel";
export type { GoalView } from "./panel";

type Panel = {
  stream: object;
  binding: string;
  goal: GoalView;
  busy: boolean;
  error: string | null;
};

// A panel can mount after the stream's initial replay. Keep only live streams' snapshots.
const panels = new Map<string, Panel>();
const listeners = new Set<() => void>();
function publish(sessionId: string, value?: Panel) {
  if (value) panels.set(sessionId, value);
  else if (!panels.delete(sessionId)) return;
  for (const listener of listeners) listener();
}

export function receiveGoalPanel(sessionId: string, stream: object, event?: GoalPanelEvent) {
  const last = panels.get(sessionId);
  if (!event?.goal) {
    if (last?.stream === stream) publish(sessionId);
    return;
  }
  const same = last?.stream === stream && last.binding === event.binding && last.goal.id === event.goal.id;
  publish(sessionId, {
    stream, binding: event.binding, goal: event.goal,
    busy: same && last.busy,
    error: same && last.goal.revision === event.goal.revision ? last.error : null,
  });
}

export function useGoalPanel(sessionId: string) {
  const selected = useRef<string | null>(null);
  const [snapshot, setSnapshot] = useState(() => panels.get(sessionId));
  useLayoutEffect(() => {
    selected.current = sessionId;
    const read = () => setSnapshot(panels.get(sessionId));
    listeners.add(read);
    read();
    return () => {
      selected.current = null;
      listeners.delete(read);
    };
  }, [sessionId]);
  const panel = snapshot === panels.get(sessionId) ? snapshot : undefined;
  const action = useCallback(async (verb: GoalVerb, objective?: string): Promise<void> => {
    const live = panels.get(sessionId);
    if (selected.current !== sessionId || !panel || !live || live.busy || live.stream !== panel.stream
      || live.binding !== panel.binding || live.goal.id !== panel.goal.id || live.goal.revision !== panel.goal.revision) {
      throw new Error("Goal changed or unavailable");
    }
    publish(sessionId, { ...live, busy: true, error: null });
    let error = null;
    try {
      const result = await sendAgentCommand(sessionId, {
        type: "goal_action", binding: panel.binding, id: panel.goal.id, revision: panel.goal.revision, verb, objective,
      });
      if (result !== null) throw new Error("Goal action unconfirmed");
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Goal action failed";
      throw cause;
    } finally {
      // SSE owns the Goal, including when a newer snapshot arrived before the POST returned.
      const latest = panels.get(sessionId);
      if (latest?.stream === panel.stream && latest.binding === panel.binding && latest.goal.id === panel.goal.id) {
        publish(sessionId, { ...latest, busy: false, error: latest.goal.revision === panel.goal.revision ? error : null });
      }
    }
  }, [panel, sessionId]);
  return { goal: panel?.goal ?? null, action, busy: panel?.busy ?? false, error: panel?.error ?? null };
}
