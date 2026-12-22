import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

type Notice = { deliveryId: string; taskId: string; content: string };
type Receipt = { state: "delivered"; entryId: string } | { state: "unknown" | "unsent"; entryId?: never };
const customType = "router-cron-notice";
const receiptTimeoutMs = 5_000;

// The host owns the session and excludes other writers, including a previous
// process on restart. Keep the original SDK operation alive across caller timeouts.
type Attempt = { file: string; sessionId: string; status: "sending" | "accepted" | "failed" };
const attempts = new Map<string, Attempt>();
let submitting = 0;

// Promise.race limits the caller's wait, not the lifetime of an SDK write.
// Also account for a queue acknowledgement whose entry is still missing.
export function pendingSubmissions(): number {
  let count = submitting;
  for (const [id, attempt] of attempts) {
    if (attempt.status === "accepted" && reconcile(attempt.file, id).state !== "delivered") count++;
  }
  return count;
}

// SessionManager.open can create/migrate files and its parser skips broken lines.
// A negative receipt needs an intact, appendable log, including inactive branches.
function inspect(file: string, deliveryId: string) {
  try {
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile()) return;
    const bytes = readFileSync(file);
    const after = lstatSync(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
        before.size !== BigInt(bytes.length) || before.size !== after.size) return;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\n")) return;
    const lines = text.slice(0, -1).split("\n");
    const header = JSON.parse(lines[0]);
    if (header?.type !== "session" || header.version !== 3 || typeof header.id !== "string" || !header.id ||
        typeof header.cwd !== "string" || !header.cwd || !Number.isFinite(Date.parse(header.timestamp))) return;
    const ids = new Set<string>();
    let entryId: string | undefined;
    for (let i = 1; i < lines.length; i++) {
      const entry = JSON.parse(lines[i]);
      if (typeof entry?.type !== "string" || !entry.type || entry.type === "session" ||
          typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || !Number.isFinite(Date.parse(entry.timestamp)) ||
          (entry.parentId !== null && !ids.has(entry.parentId))) return;
      ids.add(entry.id);
      if (entry.type === "custom_message" && entry.customType === customType) {
        if (typeof entry.details?.deliveryId !== "string" || !entry.details.deliveryId || entry.display !== true) return;
        if (entry.details.deliveryId === deliveryId) entryId ??= entry.id;
      }
    }
    return { sessionId: header.id as string, ids, entryId };
  } catch {
    return;
  }
}

function reconcile(file: string, deliveryId: string, session?: AgentSession): Receipt {
  const attempt = attempts.get(deliveryId);
  if (attempt && attempt.file !== file) return { state: "unknown" };
  const log = inspect(file, deliveryId);
  if (!log || (attempt && log.sessionId !== attempt.sessionId) || (session && log.sessionId !== session.sessionId)) {
    return { state: "unknown" };
  }
  if (log.entryId) {
    attempts.delete(deliveryId);
    return { state: "delivered", entryId: log.entryId };
  }
  // A resolved send can still mean queued. Only a failed, settled idle
  // submission with a complete negative read is safe to repeat.
  if (attempt && attempt.status !== "failed") return { state: "unknown" };
  if (session && (session.sessionManager.getEntryCount() !== log.ids.size ||
      session.sessionManager.getEntries().some((entry) => !log.ids.has(entry.id)))) return { state: "unknown" };
  attempts.delete(deliveryId);
  return { state: "unsent" };
}

export function checkNotice(file: string, deliveryId: string): Receipt {
  return reconcile(resolve(file), deliveryId);
}

/** Call under the host's session admission. Busy work stays in the durable outbox. */
export async function deliverNotice(session: AgentSession, file: string, notice: Notice): Promise<Receipt> {
  file = resolve(file);
  if (session.sessionFile !== file) return { state: "unknown" };
  const { deliveryId, taskId, content } = notice;
  const prior = reconcile(file, deliveryId, session);
  if (prior.state !== "unsent") return prior;
  if (!session.isIdle || session.isBashRunning || session.hasPendingBashMessages || session.isRetrying || session.pendingMessageCount) {
    return prior;
  }

  // No await between the idle check and submission. The SDK appends an idle
  // triggerTurn:false message synchronously, but defers a streaming one.
  const attempt: Attempt = { file, sessionId: session.sessionId, status: "sending" };
  attempts.set(deliveryId, attempt);
  async function submit() {
    submitting++;
    try {
      await session.sendCustomMessage({ customType, display: true, content, details: { deliveryId, taskId } }, { triggerTurn: false });
      attempt.status = "accepted";
    } catch {
      attempt.status = "failed";
    } finally { submitting--; }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([submit(), new Promise<void>((done) => { timer = setTimeout(done, receiptTimeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
  return reconcile(file, deliveryId, session);
}
