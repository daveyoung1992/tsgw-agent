import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { parseSessionEntries, type SessionEntry, type SessionManager } from "@earendil-works/pi-coding-agent";
import { readSubagentParentSessionId, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "../../lib/subagents";

export interface ChildUsage {
  count: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  partial: boolean;
}

export function emptyChildUsage(partial = false): ChildUsage {
  return { count: 0, requests: 0, inputTokens: 0, outputTokens: 0, elapsedMs: 0, partial };
}

type Call = { at: number; child?: string; returned?: number; completed?: number };
type Run = Pick<ChildUsage, "requests" | "inputTokens" | "outputTokens" | "partial"> & {
  call?: string;
  dispatched: number;
  started?: number;
  completed?: number;
};
const counter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Only Agent dispatches confer ownership. Polls, stop results and background reports can
// repeat the same details or arrive on another branch long after the Goal started.
function branchCalls(parent: SessionManager) {
  const calls = new Map<string, Call>();
  for (const entry of parent.getBranch()) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === "toolCall" && block.name === "Agent") calls.set(block.id, { at: Date.parse(entry.timestamp) });
      }
    } else if (message.role === "toolResult" && message.toolName === "Agent") {
      const details = message.details as { kind?: string; sessionId?: string; completedAt?: string } | undefined;
      if (details?.kind !== "pi-web-subagent" || !details.sessionId) {
        if (message.isError) calls.delete(message.toolCallId); // rejected before dispatch
        continue;
      }
      const call = calls.get(message.toolCallId) ?? { at: NaN };
      call.child = details.sessionId;
      call.returned = Date.parse(entry.timestamp);
      if (details.completedAt) call.completed = Date.parse(details.completedAt);
      calls.set(message.toolCallId, call);
    }
  }
  return calls;
}

// Match the parent's response meter. Cancellation may still carry billable tokens.
function addResponse(run: Run, message: AssistantMessage) {
  const cancelled = message.stopReason === "aborted";
  if (!cancelled) run.requests++;
  const { input, output, cacheRead = 0, cacheWrite = 0, totalTokens } = message.usage ?? {};
  if (cancelled && !message.usage) return;
  const before = run.inputTokens + run.outputTokens;
  for (const value of [input, cacheRead, cacheWrite]) {
    if (counter(value) && counter(run.inputTokens + value)) run.inputTokens += value;
    else run.partial = true;
  }
  if (counter(output) && counter(run.outputTokens + output)) run.outputTokens += output;
  else run.partial = true;
  const sum = run.inputTokens + run.outputTokens - before;
  if ((!cancelled && !sum) || (totalTokens != null && totalTokens !== 0 && totalTokens !== sum)) run.partial = true;
}

// Read raw append-only entries, including retries omitted from the model context.
// A direct chat after settlement and the idle gap before a resume belong to neither run.
function summarize(entries: readonly SessionEntry[], parentId: string): Run[] {
  if (readSubagentParentSessionId(entries) !== parentId) return [];
  const runs: Run[] = [];
  const seen = new Set<string>();
  let originalCall: string | undefined;
  let run: Run | undefined;
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    if (entry.type === "custom") {
      const data = entry.data as { status?: string; parentToolCallId?: string; dispatchedAt?: number; completedAt?: string } | undefined;
      if (entry.customType === SUBAGENT_META_TYPE) originalCall = data?.parentToolCallId;
      if (entry.customType === SUBAGENT_STATUS_TYPE && data) {
        const at = Date.parse(entry.timestamp);
        if (data.status === "queued" || (data.status === "running" && (!run || run.started !== undefined))) {
          run = { requests: 0, inputTokens: 0, outputTokens: 0, partial: false,
            call: data.parentToolCallId ?? (runs.length ? undefined : originalCall), dispatched: data.dispatchedAt ?? at };
          runs.push(run);
        }
        if (run && data.status === "running") run.started = at;
      } else if (run && entry.customType === SUBAGENT_RESULT_TYPE) {
        run.completed = Date.parse(data?.completedAt ?? entry.timestamp);
        run = undefined;
      }
    } else if (run && entry.type === "message" && entry.message.role === "assistant") {
      addResponse(run, entry.message);
    }
  }
  return runs;
}

// A synchronous snapshot must not scan the entire session catalogue or retain transcripts.
// Limit cold reads per snapshot. Later reads can fill in more children from the same branch.
const COLD_BYTES = 8 * 1024 * 1024;
export function createChildUsageReader(parent: SessionManager) {
  const cache = new Map<string, { key: string; runs: Run[] }>();

  function remember(child: SessionManager) {
    const runs = summarize(child.getEntries(), parent.getSessionId());
    cache.set(child.getSessionId(), { key: "settled", runs });
  }

  function snapshot(sinceMs: number): ChildUsage {
    const total = emptyChildUsage();
    const parentId = parent.getSessionId();
    const calls = branchCalls(parent);
    const now = Date.now();
    let remaining = COLD_BYTES;
    let files: string[] | undefined;
    function read(id: string): Run[] {
      const cached = cache.get(id);
      const active = globalThis.__piSubagentRuns?.get(id);
      if (!active && cached?.key === "settled") return cached.runs;
      const manager = active?.manager ?? globalThis.__piSessions?.get(id)?.inner.sessionManager;
      if (manager) {
        if (manager.getSessionId() !== id) return [];
        const key = `live:${manager.getEntryCount()}:${manager.getLeafId()}`;
        if (cached?.key === key) return cached.runs;
        const runs = summarize(manager.getEntries(), parentId);
        cache.set(id, { key, runs });
        return runs;
      }
      let path = globalThis.__piSessionPathCache?.get(id);
      if (!path) {
        const dir = parent.getSessionDir();
        files ??= readdirSync(dir);
        const matches = files.filter(name => name.endsWith(`_${id}.jsonl`));
        if (matches.length !== 1) return [];
        path = join(dir, matches[0]);
      }
      const stat = lstatSync(path);
      const key = `disk:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (cached?.key === key) return cached.runs;
      if (!stat.isFile() || stat.size > remaining) return [];
      remaining -= stat.size;
      const text = readFileSync(path, "utf8");
      const [header, ...entries] = parseSessionEntries(text);
      if (header?.type !== "session" || header.id !== id) return [];
      const runs = summarize(entries.filter(e => e.type !== "session"), parentId);
      // The SDK skips invalid lines. A missing response must not look like zero usage.
      if (text.split("\n").filter(line => line.trim()).length !== entries.length + 1) {
        for (const run of runs) run.partial = true;
      }
      cache.set(id, { key, runs });
      return runs;
    }

    for (const { run, dispatchedAt } of globalThis.__piSubagentRuns?.values() ?? []) {
      if (run.parentSessionId !== parentId) continue;
      const call = calls.get(run.parentToolCallId);
      if (!call) continue; // dispatched on a different branch
      if (dispatchedAt !== undefined && dispatchedAt < sinceMs) calls.delete(run.parentToolCallId);
      else call.child = run.sessionId;
    }
    const counted = new Set<Run>();
    for (const [id, call] of calls) {
      if ((call.returned ?? call.at) < sinceMs) continue;
      if (!call.child) {
        total.partial = true;
        continue;
      }
      try {
        const runs = read(call.child);
        // Older resumes lack a call id. Match a unique result or a dispatch inside
        // the parent's call interval, never the child's original creation time.
        const matches = runs.filter(r => {
          if (r.call) return r.call === id;
          if (call.completed !== undefined) return r.completed === call.completed;
          return r.dispatched >= call.at && r.dispatched <= (call.returned ?? now);
        });
        if (matches.length !== 1 || !counter(matches[0].dispatched)) {
          total.partial = true;
          continue;
        }
        const run = matches[0];
        if (run.dispatched < sinceMs || counted.has(run)) continue;
        counted.add(run);
        total.count++;
        total.requests += run.requests;
        total.partial ||= run.partial;
        for (const field of ["inputTokens", "outputTokens"] as const) {
          if (counter(total[field] + run[field])) total[field] += run[field];
          else total.partial = true;
        }
        const live = globalThis.__piSubagentRuns?.get(call.child)?.run;
        const end = run.completed ?? (live?.parentToolCallId === id ? now : undefined);
        if (!counter(end) || end < run.dispatched || (run.started === undefined && run.requests > 0)) total.partial = true;
        else if (run.started !== undefined) {
          const elapsed = end - run.started;
          if (counter(elapsed) && counter(total.elapsedMs + elapsed)) total.elapsedMs += elapsed;
          else total.partial = true;
        }
      } catch {
        total.partial = true;
      }
    }
    return total;
  }
  return { remember, snapshot };
}
