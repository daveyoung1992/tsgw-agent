"use client";

import { Suspense, createElement, lazy, useEffect, useState } from "react";
import type { SessionInfo } from "@/lib/types";

export type Run = { result: string; reason?: string; finishedAt: number; status?: string; dueAt?: number };
export type Task = {
  id: string; name: string; projectId: string; revision: number; enabled: boolean;
  schedule: { kind: "interval"; seconds: number };
  executor: { kind: "probe"; ref: string };
  policy: { recovery: boolean; repeatAfterSeconds: number | null };
  notificationSessionId?: string;
  nextDueAt: number; lastRun?: Run;
};
export type Snapshot = {
  tasks: Task[];
  projects: { id: string; cwd: string; probes: string[] }[];
  unread: { sessionId: string; entryId: string; noticeSeq: number }[];
  pending: { taskId: string; deliveryId: string; state: string; content: string }[];
  gaps: { id: string; taskId: string; dueAt: number }[];
  health: { error?: string; maintenance?: string };
};
export type PanelProps = {
  initial: Snapshot;
  sessions: SessionInfo[];
  onOpen(): void;
  onSession(session: SessionInfo, entryId?: string): void;
};

export const endpoint = "/api/tsgw/cron";

export async function request<T>(url: string, options: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", mode: "same-origin", ...options });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    const hint = response.status === 409 ? "任务已更改、正在运行或仍有未决通知，请核对后重试。" : "";
    throw new Error(`${hint}${typeof body?.error === "string" ? body.error : `HTTP ${response.status}`}`);
  }
  return body;
}

export async function readList(signal: AbortSignal) {
  const data = await request<Snapshot>(`${endpoint}?action=list`, { signal });
  if (!data.health || ![data.tasks, data.projects, data.unread, data.pending, data.gaps].every(Array.isArray)) {
    throw new Error("定时任务接口不兼容");
  }
  return data;
}

// The host also returns 503 when unconfigured. Only a valid list opts this page
// into the toolbar slot, client bundle and subsequent background refreshes.
export function useCronAvailability() {
  const [initial, setInitial] = useState<Snapshot | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    function probe() {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      detach();
      void readList(controller.signal).then(data => {
        if (!controller.signal.aborted) setInitial(data);
      }).catch(() => {});
    }
    function detach() {
      window.removeEventListener("online", probe);
      document.removeEventListener("visibilitychange", probe);
    }
    window.addEventListener("online", probe);
    document.addEventListener("visibilitychange", probe);
    probe();
    return () => { detach(); controller.abort(); };
  }, []);
  return initial;
}

const Panel = lazy(() => import("./Panel"));
export function CronPanelTrigger(props: PanelProps) {
  return createElement(Suspense, { fallback: null }, createElement(Panel, props));
}
