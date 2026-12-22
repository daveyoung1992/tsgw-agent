"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionContext } from "@/lib/types";
import { endpoint, readList, request, type PanelProps, type Run, type Snapshot, type Task } from "./index";
import styles from "./Panel.module.css";

type Action = "create" | "update" | "preview" | "pause" | "resume" | "runNow" | "remove" | "rebind" | "resolveDelivery" | "markSeen";
type Outcome = Pick<Run, "result" | "reason">;
type Controls = {
  disabled: boolean;
  submit(action: Action, task?: Task, fields?: Record<string, unknown>): Promise<Outcome | true | undefined>;
};
type Sessions = Pick<PanelProps, "sessions" | "onSession">;
type Project = Snapshot["projects"][number];
type Notice = Snapshot["unread"][number];
const format = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium", hour12: false });
const time = (ms?: number) => ms != null && Number.isFinite(new Date(ms).getTime()) ? format.format(ms) : "—";
const binding = (sessionId: string) => sessionId ? { mode: "session", sessionId } : { mode: "auto" };
const message = (error: unknown) => error instanceof Error ? error.message : "请求失败";

function Result({ run }: { run: Outcome }) {
  const label = run.result === "healthy" ? "正常" : run.result === "unhealthy" ? "异常"
    : run.result === "error" ? "无法检查" : "结果未知";
  return <span data-result={run.result}>{label}{run.reason && ` · ${run.reason}`}</span>;
}

function SessionLink({ id, entryId, sessions, onSession }: Sessions & { id: string; entryId?: string }) {
  const session = sessions.find(item => item.id === id);
  return <a href={`?session=${encodeURIComponent(id)}`} title={id} onClick={event => {
    if (!session || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSession(session, entryId);
  }}>打开会话 · {session?.name || id}</a>;
}

function Target({ project, sessions, value, change }: Pick<Sessions, "sessions"> & {
  project?: Project; value: string; change(id: string): void;
}) {
  const choices = sessions.filter(s => s.cwd === project?.cwd && !s.transient && !s.detailsPending &&
    (!s.relation || s.relation.kind === "fork"));
  return <label>通知会话
    <select value={value} onChange={e => change(e.target.value)}>
      <option value="">自动 · 首次通知时创建</option>
      {value && !choices.some(s => s.id === value) && <option disabled value={value}>{value}（不在列表）</option>}
      {choices.map(s => <option key={s.id} value={s.id}>{s.name || s.firstMessage?.slice(0, 40) || "未命名"} · {s.id}</option>)}
    </select>
  </label>;
}

function Editor({ task, projects, sessions, controls, now, done }: Pick<Sessions, "sessions"> & {
  task?: Task; projects: Project[]; controls: Controls; now: number; done(): void;
}) {
  const first = projects.find(p => p.probes.length);
  const [name, setName] = useState(task?.name ?? "");
  const [projectId, setProjectId] = useState(task?.projectId ?? first?.id ?? "");
  const [ref, setRef] = useState(task?.executor.ref ?? first?.probes[0] ?? "");
  const [seconds, setSeconds] = useState(String(task?.schedule.seconds ?? 600));
  const [repeat, setRepeat] = useState(String(task?.policy.repeatAfterSeconds ?? ""));
  const [recovery, setRecovery] = useState(task?.policy.recovery ?? false);
  const [target, setTarget] = useState(task?.notificationSessionId ?? "");
  const [preview, setPreview] = useState<Outcome>();
  const project = projects.find(p => p.id === projectId);
  const interval = Number(seconds);
  const valid = project?.probes.includes(ref) && name.trim() && Number.isSafeInteger(interval) && interval >= 60 && interval <= 31536000 &&
    (!repeat || (Number.isSafeInteger(Number(repeat)) && Number(repeat) >= 60));
  const period = interval * 1000;
  const next = task && interval === task.schedule.seconds ? task.nextDueAt : now + period;
  const start = next > now ? next : next + (Math.floor((now - next) / period) + 1) * period;
  async function send(test: boolean) {
    if (!valid) return;
    setPreview(undefined);
    const data = await controls.submit(test ? "preview" : task ? "update" : "create", task, {
      name: name.trim(), projectId, schedule: { kind: "interval", seconds: interval }, executor: { kind: "probe", ref },
      policy: { recovery, repeatAfterSeconds: repeat ? Number(repeat) : null },
      ...(test || !task ? { binding: binding(target) } : {}),
    });
    if (data && data !== true) setPreview(data);
    if (data && !test) done();
  }
  return <form className={styles.card} onChange={() => setPreview(undefined)} onSubmit={e => { e.preventDefault(); void send(false); }}>
    <h3>{task ? "编辑任务" : "新建任务"}</h3>
    <fieldset disabled={controls.disabled} className={styles.grid}>
      <label>任务名称<input required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>授权项目<select disabled={!!task} value={projectId} onChange={e => {
        setProjectId(e.target.value);
        setRef(projects.find(p => p.id === e.target.value)?.probes[0] ?? "");
        setTarget("");
      }}>
        {!project && <option value={projectId}>{projectId || "无可用项目"}</option>}
        {projects.map(p => <option key={p.id} disabled={!p.probes.length} value={p.id}>{p.id}</option>)}
      </select></label>
      <label>授权检查<select value={ref} onChange={e => setRef(e.target.value)}>
        {!project?.probes.includes(ref) && <option disabled value={ref}>请选择有效检查</option>}
        {project?.probes.map(p => <option key={p}>{p}</option>)}
      </select></label>
      <label>间隔（秒，至少 60）<input type="number" inputMode="numeric" min={60} max={31536000} required value={seconds} onChange={e => setSeconds(e.target.value)} /></label>
      {!task && <Target project={project} sessions={sessions} value={target} change={setTarget} />}
      <label>持续异常提醒（秒）<input type="number" inputMode="numeric" min={60} placeholder="留空只报一次" value={repeat} onChange={e => setRepeat(e.target.value)} /></label>
      <label className={styles.row}><input type="checkbox" checked={recovery} onChange={e => setRecovery(e.target.checked)} />恢复时通知</label>
    </fieldset>
    <p>仅运行项目已授权的检查 · {project?.cwd || "请联系管理员配置项目和检查"}</p>
    <p>异常或无法检查时通知{target ? `会话 ${target}` : "自动创建的会话"}，正常时静默。{task && "可在任务详情中改绑。"}</p>
    {interval >= 60 && interval <= 31536000 && <p>{task && !task.enabled ? "若现在恢复，" : ""}预计下三次 · {format.resolvedOptions().timeZone}<br />
      {[0, 1, 2].map(i => <span className={styles.date} key={i}>{time(start + i * period)}</span>)}</p>}
    {preview && <p role="status">预览 · <Result run={preview} /></p>}
    <div className={styles.row}>
      <button type="button" disabled={controls.disabled || !valid} onClick={() => void send(true)}>预览（不投递）</button>
      <button className={styles.primary} disabled={controls.disabled || !valid}>{task ? "保存" : "创建并启用"}</button>
      <button type="button" onClick={done}>取消</button>
    </div>
  </form>;
}

function History({ task, snapshot }: { task: Task; snapshot: Snapshot }) {
  const [runs, setRuns] = useState<Run[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void request<{ runs: Run[] }>(`${endpoint}?action=history&id=${encodeURIComponent(task.id)}`, { signal }).then(data => {
      if (!signal.aborted) { setRuns(data.runs); setError(""); }
    }).catch(err => { if (!signal.aborted) setError(message(err)); });
    return () => controller.abort();
  }, [task.id, snapshot]);
  return <section>
    <h4>运行历史</h4>
    {error && <p role="alert">{error}</p>}
    {!runs?.length && !error && <p>{runs ? "暂无记录" : "正在读取…"}</p>}
    {runs?.map((run, i) => <p key={i}>{time(run.finishedAt ?? run.dueAt)} · <Result run={run} /> {run.status}</p>)}
  </section>;
}

function TaskCard({ task, snapshot, links, controls, edit, notices }: {
  task: Task; snapshot: Snapshot; links: Sessions; controls: Controls; edit(): void; notices(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [target, setTarget] = useState(task.notificationSessionId ?? "");
  const project = snapshot.projects.find(p => p.id === task.projectId);
  const pending = snapshot.pending.filter(d => d.taskId === task.id);
  const gaps = snapshot.gaps.filter(g => g.taskId === task.id);
  const unread = snapshot.unread.filter(n => n.sessionId === task.notificationSessionId);
  const { disabled, submit } = controls;
  return <article className={styles.card}>
    <div className={styles.row}><h3>{task.name}</h3><strong>{task.enabled ? "已启用" : "已暂停"}</strong></div>
    <p>{task.projectId} / {task.executor.ref} · 每 {task.schedule.seconds} 秒</p>
    <p>下次 · {task.enabled ? time(task.nextDueAt) : "—"}</p>
    <p>最近 · {task.lastRun ? <>{time(task.lastRun.finishedAt)} · <Result run={task.lastRun} /></> : "暂无记录"}</p>
    {task.notificationSessionId ? <SessionLink {...links} id={task.notificationSessionId} /> : <p>首次通知时自动创建会话</p>}
    {pending.length + gaps.length + unread.length > 0 ? <button className={styles.warning} onClick={notices}>
      待处理 {pending.length} · 会话未读 {unread.length} · 缺口 {gaps.length}
    </button> : <p>暂无未决通知</p>}
    <div className={styles.row}>
      <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "详情"}</button>
      <button disabled={disabled} onClick={() => void submit(task.enabled ? "pause" : "resume", task)}>{task.enabled ? "暂停" : "恢复"}</button>
      <button disabled={disabled} onClick={() => {
        if (confirm(`立即检查“${task.name}”？将按策略发送通知。`)) void submit("runNow", task);
      }}>立即检查</button>
      <button disabled={disabled} onClick={edit}>编辑</button>
    </div>
    {expanded && <>
      <p>{project?.cwd || "项目未授权"} · 版本 {task.revision}</p>
      <p>{task.policy.recovery ? "恢复时通知" : "恢复时静默"} · {task.policy.repeatAfterSeconds ? `持续异常每 ${task.policy.repeatAfterSeconds} 秒提醒` : "同一故障只报一次"}</p>
      {pending.map(item => <p key={item.deliveryId}>{item.state} · {item.content}</p>)}
      <Target project={project} sessions={links.sessions} value={target} change={setTarget} />
      <div className={styles.row}>
        <button disabled={disabled || !project || target === (task.notificationSessionId ?? "")} onClick={() => {
          if (confirm("改绑会改变后续通知和确定未发通知的目标。继续？")) void submit("rebind", task, { binding: binding(target) });
        }}>改绑</button>
        <button className={styles.danger} disabled={disabled} onClick={() => {
          if (confirm(`删除“${task.name}”？将停止调度并移除运行历史及检查缺口，保留已有会话和消息。`)) void submit("remove", task);
        }}>删除</button>
      </div>
      <History task={task} snapshot={snapshot} />
    </>}
  </article>;
}

// Fetch only the recorded entry, even when the chat now shows a different branch.
// Opening a session or receiving a list refresh never acknowledges a notification.
function NoticeBody({ notice, controls, earlier }: { notice: Notice; controls: Controls; earlier: boolean }) {
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [viewed, setViewed] = useState(false);
  const end = useRef<HTMLSpanElement>(null);
  const { sessionId, entryId, noticeSeq } = notice;
  useEffect(() => {
    const controller = new AbortController();
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/context?leafId=${encodeURIComponent(entryId)}&tail=1`;
    void request<{ context: SessionContext }>(url, { signal: controller.signal }).then(({ context }) => {
      const item = context.messages[context.entryIds.indexOf(entryId)];
      if (item?.role !== "custom" || item.customType !== "router-cron-notice" || !item.display ||
        typeof item.content !== "string" || !item.content.trim()) throw new Error("找不到对应通知");
      if (!controller.signal.aborted) setBody(item.content);
    }).catch(() => { if (!controller.signal.aborted) setError("无法读取原通知，已保留未读状态。"); });
    return () => controller.abort();
  }, [sessionId, entryId]);
  useEffect(() => {
    if (!body || !end.current) return;
    const marker = end.current;
    const observer = new IntersectionObserver(entries => {
      if (document.visibilityState === "visible" && entries.some(entry => entry.isIntersecting)) setViewed(true);
    });
    function observe() {
      observer.disconnect();
      if (document.visibilityState === "visible") observer.observe(marker);
    }
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", observe); };
  }, [body]);
  if (!body) return <p role="status">{error || "正在读取…"}</p>;
  return <>
    <p className={styles.content}>{body}<span ref={end} className={styles.end} /></p>
    {earlier && <p>请先确认此会话更早的未读通知。</p>}
    <button disabled={controls.disabled || earlier || !viewed} onClick={() => {
      if (document.visibilityState === "visible") void controls.submit("markSeen", undefined, { sessionId, seenSeq: noticeSeq });
    }}>确认已读</button>
  </>;
}

function Unread({ notice, links, controls, earlier }: { notice: Notice; links: Sessions; controls: Controls; earlier: boolean }) {
  const [show, setShow] = useState(false);
  return <article className={styles.card}>
    <h3>未读通知 #{notice.noticeSeq}</h3>
    <SessionLink {...links} id={notice.sessionId} entryId={notice.entryId} />
    <button aria-expanded={show} onClick={() => setShow(!show)}>{show ? "收起通知" : "查看通知"}</button>
    {show && <NoticeBody notice={notice} controls={controls} earlier={earlier} />}
  </article>;
}

function Delivery({ item, task, controls }: { item: Snapshot["pending"][number]; task?: Task; controls: Controls }) {
  const [reason, setReason] = useState("");
  const disabled = controls.disabled || !reason.trim() || !task;
  function resolve(decision: "close" | "retry") {
    if (decision === "close" && !confirm("关闭后本次通知可能遗漏，且不会标为送达。确认承担风险？")) return;
    void controls.submit("resolveDelivery", task, { deliveryId: item.deliveryId, decision, reason: reason.trim() });
  }
  return <article className={styles.card}>
    <h3>{task?.name ?? item.taskId} · {item.state === "unknown" ? "待核实" : "待投递"}（{item.state}）</h3>
    <p className={styles.content}>{item.content}</p>
    <p>投递 ID · {item.deliveryId}</p>
    {item.state === "unknown" || item.state === "pending" ? <>
      <label>处理说明<input maxLength={200} value={reason} onChange={e => setReason(e.target.value)} /></label>
      <div className={styles.row}>
        {item.state === "pending" && <button disabled={disabled} onClick={() => resolve("retry")}>重试投递</button>}
        <button className={styles.danger} disabled={disabled} onClick={() => resolve("close")}>关闭本次投递</button>
      </div>
    </> : <p>处理中，请等待核对结果。</p>}
  </article>;
}

function Notices({ snapshot, links, controls }: { snapshot: Snapshot; links: Sessions; controls: Controls }) {
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  const first = new Set<string>();
  return <>
    {snapshot.gaps.map(gap => <article className={styles.card} key={gap.id}>
      <h3>检查缺口 · {tasks.get(gap.taskId)?.name ?? gap.taskId}</h3>
      <p>{time(gap.dueAt)} · 未保存结果，无法判断服务状态。</p>
      <button disabled={controls.disabled} onClick={() => {
        if (document.visibilityState === "visible") void controls.submit("markSeen", undefined, { gapId: gap.id });
      }}>确认缺口</button>
    </article>)}
    {snapshot.pending.map(item => <Delivery key={`${item.deliveryId}:${item.state}`} item={item} task={tasks.get(item.taskId)} controls={controls} />)}
    {[...snapshot.unread].sort((a, b) => a.noticeSeq - b.noticeSeq).map(notice => {
      const earlier = first.has(notice.sessionId);
      first.add(notice.sessionId);
      return <Unread key={JSON.stringify([notice.sessionId, notice.entryId, notice.noticeSeq])} {...{ notice, links, controls, earlier }} />;
    })}
  </>;
}

export default function Panel({ initial, sessions, onOpen, onSession }: PanelProps) {
  const [snapshot, setSnapshot] = useState(initial);
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"tasks" | "notices" | "create" | Task>("tasks");
  const [failure, setFailure] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const refresh = useCallback(async () => {
    if (document.visibilityState !== "visible") return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const data = await readList(controller.signal);
      if (!controller.signal.aborted) { setSnapshot(data); setNow(Date.now()); setFailure(""); }
    } catch (error) {
      if (!controller.signal.aborted) setFailure(`刷新失败，显示上次数据 · ${message(error)}`);
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, []);
  useEffect(() => {
    function visible() {
      if (document.visibilityState !== "visible") reading.current?.abort();
      else void refresh();
    }
    if (open) void refresh();
    const timer = window.setInterval(() => { if (!reading.current) void refresh(); }, open ? 8000 : 30000);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    return () => {
      clearInterval(timer);
      reading.current?.abort();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
    };
  }, [open, refresh]);

  const { health, unread, pending, gaps, tasks, projects } = snapshot;
  const warning = failure || (health.maintenance && `维护中 · ${health.maintenance}`) ||
    (health.error === "capacity" ? "通知容量不足，请先核实投递或确认已读。" : health.error && `调度异常 · ${health.error}`);
  const count = unread.length + pending.length + gaps.length;
  const label = `定时任务${count ? ` · ${count} 条待处理` : ""}${warning ? ` · ${warning}` : ""}`;
  const disabled = !!(busy || failure || health.maintenance || (health.error && health.error !== "capacity"));
  const controls: Controls = { disabled, async submit(action, task, fields) {
    if (disabled || writing.current || document.visibilityState !== "visible") return;
    writing.current = true;
    setBusy(true);
    setActionError("");
    try {
      const reply = await request<Partial<Outcome>>(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", "x-pi-cron": "1" },
        body: JSON.stringify({ action, requestId: crypto.randomUUID(), id: task?.id, revision: task?.revision, ...fields }),
      });
      if (action !== "preview") return true;
      if (!reply.result) throw new Error("缺少预览结果");
      return { result: reply.result, reason: reply.reason };
    } catch (error) {
      setActionError(`未确认操作成功，请核对状态 · ${message(error)}`);
    } finally {
      await refresh();
      writing.current = false;
      setBusy(false);
    }
  } };
  const links: Sessions = { sessions, onSession(session, entryId) {
    dialog.current?.close();
    onSession(session, entryId);
  } };
  function navigate(next: typeof view) {
    if (next === "create" || typeof next === "object") setNow(Date.now());
    setActionError("");
    setView(next);
  }
  return <>
    <button type="button" className={styles.trigger} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { onOpen(); setOpen(true); dialog.current?.showModal(); }}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v4m10-4v4M3 10h18m-9 3v3l2 1" />
      </svg>
      {(warning || count > 0) && <span className={styles.badge}>{warning ? "!" : count > 99 ? "99+" : count}</span>}
    </button>
    <dialog ref={dialog} aria-label="定时任务" className={styles.dialog} onKeyDown={event => event.stopPropagation()}
      onClose={() => { setOpen(false); navigate("tasks"); }}>
      {open && <>
        <header className={styles.row}>
          <h2>定时任务</h2>
          <button onClick={() => void refresh()}>刷新</button>
          <button onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        <nav className={styles.row}>
          <button disabled={busy} aria-pressed={view === "tasks"} onClick={() => navigate("tasks")}>任务 {tasks.length}</button>
          <button disabled={busy} aria-pressed={view === "notices"} onClick={() => navigate("notices")}>通知 {count}</button>
          <button disabled={disabled} aria-pressed={view === "create"} onClick={() => navigate("create")}>新建</button>
        </nav>
        {warning && <p role="alert">{warning}</p>}
        {actionError && <p role="alert">{actionError}</p>}
        {busy && <p role="status">正在处理…</p>}
        <div className={styles.scroll} key={typeof view === "string" ? view : `edit-${view.id}`}>
          {view === "tasks" ? <>
            <p>本地时间 · {format.resolvedOptions().timeZone}</p>
            {!tasks.length && <p>暂无任务</p>}
            {tasks.map(task => <TaskCard key={`${task.id}:${task.revision}`} {...{ task, snapshot, links, controls }}
              edit={() => navigate(task)} notices={() => navigate("notices")} />)}
          </> : view === "notices" ? count ? <Notices {...{ snapshot, links, controls }} /> : <p>暂无待处理通知</p>
            : <Editor task={view === "create" ? undefined : view} {...{ projects, sessions, controls, now }} done={() => navigate("tasks")} />}
        </div>
      </>}
    </dialog>
  </>;
}
