"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useGoalPanel } from "./useGoalPanel";
import { goalPanelText, type GoalPanelText } from "./goal-panel-text";
import styles from "./GoalPanel.module.css";

type PanelState = ReturnType<typeof useGoalPanel>;
type Goal = NonNullable<PanelState["goal"]>;
type GoalAction = PanelState["action"];
type IconName = "pause" | "resume" | "edit" | "clear" | "chevron" | "check" | "clock";

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, React.ReactNode> = {
    pause: <path d="M9 5v14M15 5v14" />,
    resume: <path d="m9 5 11 7-11 7z" />,
    edit: <path d="m15 5 4 4M4 20l5-1 12-12a2.8 2.8 0 0 0-4-4L5 15z" />,
    clear: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7M14 10v7" />,
    chevron: <path d="m9 5 7 7-7 7" />,
    check: <path d="m5 12 4 4L19 6" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  };
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {paths[name]}
    </svg>
  );
}

function ActionButton({ icon, label, disabled, onClick }: {
  icon: "pause" | "resume" | "edit" | "clear";
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={styles.action} data-action={icon} title={label} aria-label={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

function formatElapsed(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
}

/** Each new authoritative sample remounts the clock, adding only local monotonic time. */
function ElapsedTime({ elapsedMs, active, label }: { elapsedMs: number; active: boolean; label: string }) {
  const [delta, setDelta] = useState(0);
  useEffect(() => {
    if (!active) return;
    const started = performance.now();
    const tick = () => setDelta(performance.now() - started);
    const timer = window.setInterval(tick, 250);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active]);
  const elapsed = formatElapsed(elapsedMs + delta);
  return (
    <span className={styles.elapsed} role="timer" title={`${label} ${elapsed}`} aria-label={`${label} ${elapsed}`}>
      <Icon name="clock" />
      {elapsed}
    </span>
  );
}

function boundedPercent(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
}

function Progress({ value, label, locale }: { value: number | null; label: string; locale: string }) {
  const percent = boundedPercent(value);
  const display = percent === null ? "—" : new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(percent) + "%";
  return (
    <div className={styles.progress} title={`${label} ${display}`}>
      <span className={styles.track} role="progressbar" aria-label={label} aria-valuenow={percent ?? undefined} aria-valuetext={display}>
        {percent !== null && <span className={styles.fill} style={{ width: `${percent}%` }} />}
      </span>
      <span className={styles.percent} aria-hidden="true">{display}</span>
    </div>
  );
}

function ObjectiveEditor({ objective, busy, text, onCancel, onSave }: {
  objective: string;
  busy: boolean;
  text: GoalPanelText;
  onCancel: () => void;
  onSave: (objective: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(objective);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy && draft.trim() && draft.trim() !== objective) void onSave(draft.trim());
  };
  return (
    <form className={styles.editor} onSubmit={submit}>
      <label className={styles.label}>
        {text.objective}
        <textarea ref={field} value={draft} onChange={event => setDraft(event.target.value)} disabled={busy} rows={3} maxLength={4000} dir="auto" />
      </label>
      <div className={styles.editorActions}>
        <button type="button" disabled={busy} onClick={onCancel}>{text.cancel}</button>
        <button type="submit" disabled={busy || !draft.trim() || draft.trim() === objective}>{text.save}</button>
      </div>
    </form>
  );
}

function GoalPanelContent({ goal, action, busy, error }: Omit<PanelState, "goal"> & { goal: Goal }) {
  const { locale } = useI18n();
  const text = goalPanelText(locale);
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const active = goal.status === "active";
  const complete = goal.status === "complete";
  const resumable = goal.status === "paused" || goal.status === "blocked" || goal.status === "budget_limited";
  const statuses: Record<string, string> = { active: text.active, paused: text.paused, blocked: text.blocked, budget_limited: text.budget_limited, complete: text.complete };
  const statusLabel = statuses[goal.status] ?? goal.status;
  const toggleLabel = expanded ? text.collapse : complete ? text.viewResult : text.expand;
  const hasReason = Boolean(goal.reason.trim());
  const summaryReason = hasReason && !complete;
  const summary = summaryReason ? goal.reason : complete ? text.viewResult : text.overall;
  const completedItems = goal.items.filter(item => item.done).length;
  const numberFormat = new Intl.NumberFormat(locale);
  const count = (value: number | null) => value === null ? "—" : numberFormat.format(value);

  async function perform(verb: Parameters<GoalAction>[0], objective?: string) {
    if (busy) return;
    setActionError(null);
    try {
      await action(verb, objective);
      if (verb === "update") setEditing(false);
    } catch (cause) {
      setActionError(cause instanceof Error && cause.message ? cause.message : text.actionFailed);
    }
  }

  const visibleError = error || actionError;
  return (
    <section className={styles.panel} data-status={goal.status} aria-label={text.goal} aria-busy={busy}>
      <div className={styles.header}>
        <span className={styles.status}>{statusLabel}</span>
        <span className={styles.objective} title={goal.objective} dir="auto">{goal.objective}</span>
        <div className={styles.actions}>
          {(active || resumable) && (
            <ActionButton icon={active ? "pause" : "resume"} label={active ? text.pause : text.resume} disabled={busy} onClick={() => void perform(active ? "pause" : "resume")} />
          )}
          {!complete && <ActionButton icon="edit" label={text.edit} disabled={busy} onClick={() => { setExpanded(true); setEditing(true); }} />}
          <ActionButton icon="clear" label={text.clear} disabled={busy} onClick={() => { if (window.confirm(text.confirmClear)) void perform("clear"); }} />
        </div>
      </div>
      <div id={detailsId} className={styles.details} hidden={!expanded}>
        {editing && !complete ? (
          <ObjectiveEditor key={goal.objective} objective={goal.objective} busy={busy} text={text} onCancel={() => setEditing(false)} onSave={objective => perform("update", objective)} />
        ) : (
          <div className={styles.detailText}>
            <strong>{text.objective}</strong>
            <p dir="auto">{goal.objective}</p>
          </div>
        )}
        {hasReason && <div className={styles.detailText}><strong>{text.reason}</strong><p dir="auto">{goal.reason}</p></div>}
        {complete && <div className={styles.result}><strong>{text.result}</strong><p dir="auto">{goal.result || text.noResult}</p></div>}
        <div className={styles.detailText}>
          <strong>{text.current}</strong>
          <p dir="auto">{goal.progress || text.noProgress}</p>
        </div>
        {goal.items.length > 0 && (
          <div>
            <div className={styles.checklistHeader}><strong>{text.checklist}</strong><span>{completedItems}/{goal.items.length} {text.done}</span></div>
            <ul className={styles.checklist}>
              {goal.items.map(item => (
                <li key={item.id} className={styles.item}>
                  <div className={styles.itemTitle}>
                    <span className={styles.itemMark} data-done={item.done} role="img" title={item.done ? text.done : text.pending} aria-label={item.done ? text.done : text.pending}>
                      {item.done && <Icon name="check" />}
                    </span>
                    <span dir="auto">{item.title}</span>
                  </div>
                  <Progress value={item.percent} label={item.title} locale={locale} />
                </li>
              ))}
            </ul>
          </div>
        )}
        <dl className={styles.metrics}>
          <div><dt>{text.input}</dt><dd>{count(goal.inputTokens)}</dd></div>
          <div><dt>{text.output}</dt><dd>{count(goal.outputTokens)}</dd></div>
          <div><dt>{text.children}</dt><dd>{count(goal.children)}</dd></div>
        </dl>
      </div>
      <div className={styles.summary}>
        <button type="button" className={styles.toggle} onClick={() => setExpanded(!expanded)} aria-expanded={expanded} aria-controls={detailsId} aria-label={toggleLabel} aria-describedby={summaryReason ? `${detailsId}-reason` : undefined} title={summaryReason ? goal.reason : toggleLabel}>
          <Icon name="chevron" />
          <span id={summaryReason ? `${detailsId}-reason` : undefined} className={summaryReason ? styles.reason : undefined} dir="auto">{summary}</span>
        </button>
        <Progress value={goal.percent} label={text.overall} locale={locale} />
        <ElapsedTime key={`${goal.revision}:${goal.status}:${goal.elapsedMs}`} elapsedMs={goal.elapsedMs} active={active} label={text.elapsed} />
      </div>
      {visibleError && <div className={styles.error} role="alert">{visibleError}</div>}
    </section>
  );
}

export function GoalPanel({ sessionId, deliveredGoalId }: { sessionId: string; deliveredGoalId?: string }) {
  const state = useGoalPanel(sessionId);
  if (!state.goal) return null;
  if (state.goal.status === "complete" && deliveredGoalId === state.goal.id) return null;
  return <GoalPanelContent key={JSON.stringify([sessionId, state.goal.id])} {...state} goal={state.goal} />;
}
