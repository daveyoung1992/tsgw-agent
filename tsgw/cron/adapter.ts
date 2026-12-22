import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import type { AgentSessionWrapper } from "../../lib/agent-session-wrapper";
import { invalidateSessionListCache, invalidateSessionManagerCache, readSessionHeader } from "../../lib/session-reader";
import { SIDE_META_TYPE } from "../../lib/side-session";
import { SUBAGENT_META_TYPE } from "../../lib/subagents";
import { checkNotice, deliverNotice } from "./delivery";
import { captureTargetRoot, prepareTarget, publishTarget, resolveTarget, type DirectoryIdentity, type TargetIntent } from "./target";

export { createNoticeSnapshot, updateNoticeSnapshot, listNotices, markSeen } from "./notices";
export type { NoticeSnapshot, NoticeReceipt, CronNotice, NoticeSeen } from "./notices";

export interface AdapterAccess {
  getSession(id: string): AgentSessionWrapper | undefined;
  hasOwner(id: string): boolean;
  reopenSession(id: string, file: string): Promise<AgentSessionWrapper>;
}

export interface AdapterIntent extends TargetIntent {
  previousTargetId?: string;
}

export interface AdapterTask {
  id: string;
  name: string;
  cwd: string;
  notificationSessionId?: string;
  bindingGeneration: number;
  rootIdentity?: DirectoryIdentity;
  intent?: AdapterIntent;
}

export interface AdapterDelivery {
  deliveryId: string;
  content: string;
  state: string;
  targetId?: string;
  generation?: number;
  senderPid?: number;
}

type Receipt = Awaited<ReturnType<typeof deliverNotice>>;
type Target = { sessionId: string; file: string };
const unsent = { state: "unsent" } as const;
const unknown = { state: "unknown" } as const;

function matches(wrapper: AgentSessionWrapper, id: string, file: string, cwd: string): boolean {
  try {
    return wrapper.sessionId === id && wrapper.sessionFile === file
      && realpathSync(wrapper.cwd) === realpathSync(cwd)
      && !wrapper.inner.sessionManager.getEntries().some(entry => entry.type === "custom"
        && (entry.customType === SIDE_META_TYPE || entry.customType === SUBAGENT_META_TYPE));
  } catch {
    return false;
  }
}

function idle(wrapper: AgentSessionWrapper): boolean {
  if (!wrapper.isAlive() || wrapper.isRunning() || wrapper.isExtensionShutdownRequested()) return false;
  const snapshot = wrapper.getDebugSnapshot();
  const session = wrapper.inner as AgentSession;
  return (snapshot.extensions === "bound" || snapshot.chatOnly && snapshot.extensions === "none")
    && !snapshot.run.mutatingCommands && !snapshot.run.replacement
    && session.isIdle && !session.isBashRunning && !session.hasPendingBashMessages
    && !session.isRetrying && !session.pendingMessageCount;
}

/** The host owns task state and serializes management changes with dispatch. A failing
 * save must stop the host's writes until it has recovered the durable snapshot. */
export function createAdapter(access: AdapterAccess) {
  const taskTails = new Map<string, Promise<void>>();
  const hasOwner = (id: string) => access.hasOwner(id) || !!access.getSession(id)?.isAlive();
  const lookup = (id: string, cwd: string, rootIdentity: DirectoryIdentity) =>
    resolveTarget(id, cwd, { hasOwner, rootIdentity });

  async function validate(id: string, cwd: string): Promise<DirectoryIdentity> {
    const root = await captureTargetRoot();
    const result = await lookup(id, cwd, root);
    const wrapper = access.getSession(id);
    if (result.status !== "found" || wrapper?.isAlive() && !matches(wrapper, id, result.file, cwd)) {
      throw new Error("Cannot verify an ordinary notification session in the project");
    }
    return root;
  }

  async function missing(task: AdapterTask): Promise<boolean> {
    const { notificationSessionId: id, cwd, bindingGeneration, rootIdentity } = task;
    if (!id || !rootIdentity) return false;
    try {
      const result = await lookup(id, cwd, rootIdentity);
      return result.status === "not_found" && task.notificationSessionId === id && task.cwd === cwd
        && task.bindingGeneration === bindingGeneration && task.rootIdentity === rootIdentity && !hasOwner(id);
    } catch {
      return false;
    }
  }

  async function resolveBinding(task: AdapterTask, root: DirectoryIdentity, save: () => void): Promise<Target | undefined> {
    const { notificationSessionId: previousTargetId, bindingGeneration, cwd } = task;
    let intent = task.intent;
    const current = () => task.notificationSessionId === previousTargetId && task.bindingGeneration === bindingGeneration
      && task.cwd === cwd && task.intent === intent;
    const generation = bindingGeneration + (previousTargetId ? 1 : 0);
    if (!Number.isSafeInteger(bindingGeneration) || bindingGeneration < 0 || !Number.isSafeInteger(generation)) return;

    if (previousTargetId) {
      const result = await lookup(previousTargetId, cwd, root);
      if (!current()) return;
      if (result.status === "found" && !intent) return { sessionId: previousTargetId, file: result.file };
      if (result.status !== "not_found" || !task.rootIdentity || hasOwner(previousTargetId)) return;
    }

    if (!intent) {
      try {
        const prepared = await prepareTarget(cwd, task.name, task.id, generation);
        await captureTargetRoot(root);
        if (!current() || previousTargetId && hasOwner(previousTargetId)) return;
        intent = { ...prepared, previousTargetId };
      } catch {
        return;
      }
      task.intent = intent;
      task.rootIdentity = root;
      save();
    }

    // Resume the exact reservation, with the old binding still present in task state.
    // A changed project, generation or binding needs explicit host reconciliation.
    let target: Target;
    try {
      if (intent.taskId !== task.id || intent.generation !== generation || intent.previousTargetId !== previousTargetId
        || intent.cwd !== realpathSync(cwd)) return;
      await captureTargetRoot(intent.root);
      if (previousTargetId && (await lookup(previousTargetId, cwd, root)).status !== "not_found") return;
      if (!current() || previousTargetId && hasOwner(previousTargetId)) return;
      if (hasOwner(intent.sessionId) && (await lookup(intent.sessionId, cwd, root)).status !== "found") return;
      if (!current() || previousTargetId && hasOwner(previousTargetId)) return;
      target = await publishTarget(intent);
      // Publication may yield to opening/closing owners. Recheck before committing the binding.
      if (previousTargetId && (await lookup(previousTargetId, cwd, root)).status !== "not_found") return;
      if (!current() || previousTargetId && hasOwner(previousTargetId)) return;
    } catch {
      return;
    }

    task.notificationSessionId = target.sessionId;
    task.bindingGeneration = generation;
    task.rootIdentity = root;
    delete task.intent;
    save();
    return target;
  }

  function refresh(file: string, receipt: Receipt): Receipt {
    if (receipt.state === "delivered") {
      invalidateSessionManagerCache(file);
      invalidateSessionListCache();
    }
    return receipt;
  }

  async function reconcile(task: AdapterTask, delivery: AdapterDelivery, root: DirectoryIdentity): Promise<Receipt> {
    const { targetId, deliveryId, generation } = delivery;
    if (!targetId || generation === undefined) return unknown;
    const result = await lookup(targetId, task.cwd, root);
    if (result.status !== "found" || readSessionHeader(result.file)?.id !== targetId) return unknown;
    const receipt = checkNotice(result.file, deliveryId);
    if (receipt.state !== "unsent") return refresh(result.file, receipt);

    // A compromised predecessor may still have a request inside the SDK.
    // PID reuse is conservative: keep the uncertain receipt for review.
    if (delivery.senderPid !== undefined && delivery.senderPid !== process.pid) {
      try { process.kill(delivery.senderPid, 0); return unknown; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return unknown; }
    }
    // A negative disk read alone cannot settle an opening/closing owner or a
    // manager that still holds the notice in memory. checkNotice also tracks
    // unsettled SDK submissions made by this process, including timeouts.
    const wrapper = access.getSession(targetId);
    if (hasOwner(targetId)) {
      if (!wrapper || !matches(wrapper, targetId, result.file, task.cwd) || !idle(wrapper)) return unknown;
      if (wrapper.inner.sessionManager.getEntries().some(entry => entry.type === "custom_message"
        && entry.customType === "router-cron-notice" && (entry.details as { deliveryId?: string } | undefined)?.deliveryId === deliveryId)) return unknown;
    }
    return unsent;
  }

  async function dispatchOne(task: AdapterTask, delivery: AdapterDelivery, save: () => void): Promise<Receipt> {
    const retryable = delivery.state === "pending" || delivery.state === "resolving" || delivery.state === "unsent";
    let root: DirectoryIdentity;
    try {
      root = await captureTargetRoot(task.rootIdentity);
    } catch {
      return retryable ? unsent : unknown;
    }
    // Never resolve the current binding or open/create a session for an uncertain send.
    if (!retryable) return reconcile(task, delivery, root);

    const target = await resolveBinding(task, root, save);
    if (!target) return unsent;
    const { sessionId, file } = target;
    const { bindingGeneration: generation, cwd } = task;
    let wrapper = access.getSession(sessionId);
    try {
      if (!wrapper?.isAlive()) {
        wrapper = await access.reopenSession(sessionId, file);
        // Normal startup binds extensions asynchronously. Give it a bounded
        // chance to settle; a parked startup remains in the durable outbox.
        if (wrapper.getDebugSnapshot().extensions === "binding") {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([wrapper.waitUntilReady(), new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); })]);
          } finally {
            clearTimeout(timer);
          }
        }
      }
    } catch {
      return unsent;
    }
    if (!matches(wrapper, sessionId, file, cwd) || !idle(wrapper)) return unsent;

    // Share the wrapper's existing prompt admission, without MCP preparation or
    // a prompt. A busy session leaves the delivery to the durable outbox.
    const release = await wrapper.acquirePromptAdmission();
    try {
      const verified = await lookup(sessionId, cwd, root);
      if (verified.status !== "found" || verified.file !== file || task.notificationSessionId !== sessionId
        || task.bindingGeneration !== generation || task.cwd !== cwd || task.intent
        || access.getSession(sessionId) !== wrapper || !matches(wrapper, sessionId, file, cwd) || !idle(wrapper)) return unsent;
      let finish: () => void;
      try {
        finish = wrapper.beginCustomMessageSubmission();
      } catch {
        return unsent;
      }
      try {
        task.rootIdentity = root;
        delivery.targetId = sessionId;
        delivery.generation = generation;
        delivery.senderPid = process.pid;
        delivery.state = "sending";
        save();
        // No await between the saved sending record and SDK submission. The
        // caller commits the returned receipt and unread sequence together.
        const receipt = await deliverNotice(wrapper.inner as AgentSession, file, {
          deliveryId: delivery.deliveryId, taskId: task.id, content: delivery.content,
        }).catch(() => unknown);
        return refresh(file, receipt);
      } finally {
        finish();
      }
    } finally {
      release();
    }
  }

  async function dispatch(task: AdapterTask, delivery: AdapterDelivery, save: () => void): Promise<Receipt> {
    const previous = taskTails.get(task.id);
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    taskTails.set(task.id, tail);
    try {
      await previous;
      return await dispatchOne(task, delivery, save);
    } finally {
      release();
      if (taskTails.get(task.id) === tail) taskTails.delete(task.id);
    }
  }

  return { validate, dispatch, missing };
}
