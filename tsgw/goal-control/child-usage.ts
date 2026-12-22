import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
type Run = ChildUsage & { call?: string; dispatched: number; started?: number; completed?: number };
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
        if (data.status === "queued" || (data.status === "running" && run?.started === undefined && !run)) {
          run = { ...emptyChildUsage(), count: 1, call: data.parentToolCallId ?? (runs.length ? undefined : originalCall),
            dispatched: data.dispatchedAt ?? at };
          runs.push(run);
        }
        if (run && data.status === "running") run.started = at;
      } else if (run && entry.customType === SUBAGENT_RESULT_TYPE) {
        run.completed = Date.parse(data?.completedAt ?? entry.timestamp);
        run = undefined;
      }
    } else if (run && entry.type === "message" && entry.message.role === "assistant") {
      run.requests++;
      const { input, cacheRead = 0, cacheWrite = 0, output } = entry.message.usage ?? {};
      if (counter(input) && counter(cacheRead) && counter(cacheWrite) && counter(input + cacheRead + cacheWrite + run.inputTokens)) {
        run.inputTokens += input + cacheRead + cacheWrite;
      } else run.partial = true;
      if (counter(output) && counter(output + run.outputTokens)) run.outputTokens += output;
      else run.partial = true;
    }
  }
  return runs;
}

// A synchronous snapshot must not scan the entire session catalogue or retain transcripts.
// Limit cold reads per snapshot. Later reads can fill in more children from the same branch.
const COLD_BYTES = 8 * 1024 * 1024;
export function createChildUsageReader(parent: SessionManager) {
  const cache = new Map<string, { key: string; runs: Run[] }>();
  return (sinceMs: number): ChildUsage => {
    const total = emptyChildUsage();
    const parentId = parent.getSessionId();
    const calls = branchCalls(parent);
    const now = Date.now();
    let remaining = COLD_BYTES;
    let files: string[] | undefined;
    function read(id: string): Run[] {
      const manager = globalThis.__piSubagentRuns?.get(id)?.manager ?? globalThis.__piSessions?.get(id)?.inner.sessionManager;
      const cached = cache.get(id);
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
      const [header, ...entries] = parseSessionEntries(readFileSync(path, "utf8"));
      if (header?.type !== "session" || header.id !== id) return [];
      const runs = summarize(entries.filter(e => e.type !== "session"), parentId);
      cache.set(id, { key, runs });
      return runs;
    }

    for (const { run, dispatchedAt } of globalThis.__piSubagentRuns?.values() ?? []) {
      if (run.parentSessionId !== parentId || (dispatchedAt !== undefined && dispatchedAt < sinceMs)) continue;
      const call = calls.get(run.parentToolCallId);
      if (call) call.child = run.sessionId;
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
        const matches = runs.filter(r => r.call ? r.call === id :
          (call.completed !== undefined && r.completed === call.completed) ||
          (r.dispatched >= call.at && r.dispatched <= (call.returned ?? now)));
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
        if (end === undefined || !counter(end) || (run.started !== undefined && !counter(end - run.started))) total.partial = true;
        else if (run.started !== undefined) total.elapsedMs += end - run.started;
      } catch {
        total.partial = true;
      }
    }
    return total;
  };
}
