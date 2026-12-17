import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AgentSession } from "@earendil-works/pi-coding-agent";

type Image = { data: string; mimeType: string };
type Rows = { steering: string[]; followUp: string[] };
export type GoalDraft = Rows & { images?: Image[]; goalReceipt?: string };

// Pi's clearQueue returns text only. Observe the two public enqueue methods for the
// lifetime of a Goal so images survive even in one-at-a-time mode. Never persist images.
export function goalDrafts(candidate: unknown) {
  if (!(candidate instanceof AgentSession)) return undefined;
  const session = candidate;
  const { agent } = session;
  const pictures: Record<keyof Rows, Image[][]> = { steering: [], followUp: [] };
  // A late, already admitted prompt must not invalidate an in-flight receipt.
  const held: GoalDraft[] = [];
  let release: (() => void) | undefined;
  const sizes = () => ({ steering: session.getSteeringMessages().length, followUp: session.getFollowUpMessages().length });
  function sync() {
    const lengths = sizes();
    for (const kind of ["steering", "followUp"] as const) {
      const rows = pictures[kind];
      if (rows.length > lengths[kind]) rows.splice(0, rows.length - lengths[kind]);
    }
  }
  function enter() {
    if (release || held.length || session.pendingMessageCount) throw new Error("Return outstanding drafts before starting another Goal");
    const steer = agent.steer;
    const follow = agent.followUp;
    function observe(kind: keyof Rows, send: (message: AgentMessage) => void) {
      return function (message: AgentMessage) {
        send.call(agent, message);
        if (message.role !== "user") return;
        const images = Array.isArray(message.content) ? message.content.flatMap(part => part.type === "image"
          ? [{ data: part.data, mimeType: part.mimeType }] : []) : [];
        if (pictures[kind].length < sizes()[kind]) pictures[kind].push(images);
        if (held.length) hold({ steering: [], followUp: [] });
      };
    }
    const a = observe("steering", steer);
    const b = observe("followUp", follow);
    agent.steer = a;
    agent.followUp = b;
    const off = session.subscribe(event => { if (event.type === "queue_update") sync(); });
    function unbind() {
      if (release !== unbind) return;
      if (agent.steer === a) agent.steer = steer;
      if (agent.followUp === b) agent.followUp = follow;
      off();
      pictures.steering = []; pictures.followUp = [];
      release = undefined;
    }
    release = unbind;
    return unbind;
  }
  function take(parked: GoalDraft): GoalDraft {
    sync();
    const attachments = [...pictures.steering.flat(), ...pictures.followUp.flat()];
    const cleared = session.clearQueue();
    const images = [...attachments, ...(parked.images ?? [])];
    return {
      steering: [...cleared.steering, ...parked.steering],
      followUp: [...cleared.followUp, ...parked.followUp],
      ...(images.length ? { images } : {}),
    };
  }
  function hold(parked: GoalDraft) {
    const draft = take(parked);
    if (draft.steering.length || draft.followUp.length || draft.images?.length) {
      held.push({ ...draft, goalReceipt: randomUUID() });
    }
    return held[0];
  }
  return {
    enter,
    leave: () => release?.(),
    get active() { return Boolean(release); },
    get pending() { return held.length > 0; },
    // An automatic stop has no POST response in which to return the draft. Show it
    // through the existing Recall UI, never in the SDK queue or the model transcript.
    hold,
    rows(): Rows | undefined {
      if (held.length === 0) return undefined;
      return { steering: held.flatMap(d => d.steering), followUp: held.flatMap(d => d.followUp) };
    },
    ack(receipt: unknown) {
      if (held.length && held[0].goalReceipt === receipt) held.shift();
    },
  };
}
