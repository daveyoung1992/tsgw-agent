// P0 prototype for cron-plan.md §5.3. The owner must validate the on-disk
// delivery receipt, serialize updates against the latest committed snapshot,
// and persist the result in the same transaction as delivery confirmation.
// Authentication, visibility checks, retention and durable storage belong to
// the host. This prototype retains every receipt to preserve deduplication.

export interface NoticeReceipt {
  readonly deliveryId: string;
  readonly sessionId: string;
  readonly entryId: string;
}

export interface CronNotice extends NoticeReceipt {
  readonly noticeSeq: number;
}

export interface NoticeSeen {
  readonly userId: string;
  readonly sessionId: string;
  readonly seenSeq: number;
}

/** JSON-serializable state for one instance, independent of tasks and runs. */
export interface NoticeSnapshot {
  readonly schemaVersion: 1;
  readonly lastNoticeSeq: number;
  readonly notices: readonly CronNotice[];
  readonly seen: readonly NoticeSeen[];
}

export function createNoticeSnapshot(): NoticeSnapshot {
  return { schemaVersion: 1, lastNoticeSeq: 0, notices: [], seen: [] };
}

function requireId(value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("Expected a non-empty notice identifier");
  }
}

/** Record a confirmed delivery once. Reconciliation can replay the same receipt. */
export function updateNoticeSnapshot(snapshot: NoticeSnapshot, receipt: NoticeReceipt): NoticeSnapshot {
  const { deliveryId, sessionId, entryId } = receipt;
  requireId(deliveryId);
  requireId(sessionId);
  requireId(entryId);

  const existing = snapshot.notices.find((notice) => notice.deliveryId === deliveryId);
  if (existing) {
    if (existing.sessionId !== sessionId || existing.entryId !== entryId) {
      throw new Error("Conflicting notice delivery receipt");
    }
    return snapshot;
  }
  if (snapshot.notices.some((notice) => notice.sessionId === sessionId && notice.entryId === entryId)) {
    throw new Error("Notice entry already belongs to another delivery");
  }

  const noticeSeq = snapshot.lastNoticeSeq + 1;
  if (!Number.isSafeInteger(noticeSeq)) throw new RangeError("Notice sequence exhausted");
  return {
    ...snapshot,
    lastNoticeSeq: noticeSeq,
    notices: [...snapshot.notices, { deliveryId, sessionId, entryId, noticeSeq }],
  };
}

/**
 * Acknowledge through the exact delivered sequence observed by this user.
 * The caller supplies the authenticated identity and the observed sequence,
 * including on retries. A later delivery cannot be covered by an old ack.
 */
export function markSeen(snapshot: NoticeSnapshot, userId: string, sessionId: string, seenSeq: number): NoticeSnapshot {
  requireId(userId);
  requireId(sessionId);
  if (!Number.isSafeInteger(seenSeq) || seenSeq <= 0 || !snapshot.notices.some(
    (notice) => notice.sessionId === sessionId && notice.noticeSeq === seenSeq,
  )) {
    throw new RangeError("Sequence does not identify a delivered notice in this session");
  }

  const previous = snapshot.seen.find((seen) => seen.userId === userId && seen.sessionId === sessionId);
  if (previous && previous.seenSeq >= seenSeq) return snapshot;
  return {
    ...snapshot,
    seen: [
      ...snapshot.seen.filter((seen) => seen !== previous),
      { userId, sessionId, seenSeq },
    ],
  };
}

/** Full authoritative unread list for login, refresh and reconnect. Each item
 * retains the exact session and message entry locator, including old branches. */
export function listNotices(snapshot: NoticeSnapshot, userId: string): readonly CronNotice[] {
  requireId(userId);
  const seenBySession = new Map(snapshot.seen.filter((seen) => seen.userId === userId)
    .map((seen) => [seen.sessionId, seen.seenSeq]));
  return snapshot.notices.filter((notice) => notice.noticeSeq > (seenBySession.get(notice.sessionId) ?? 0));
}
