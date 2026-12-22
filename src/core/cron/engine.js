import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadToolkit } from '../config.js';
import { cronNotion } from '../mcp.js';
import { loadConfig, resolveProbe, runProbe } from './probe.js';
import { claim, observe, delivered, replacement } from './policy.js';

const day = 86400000;
const reads = new Set(['list', 'get', 'history', 'listNotices']);
const changes = new Set([
  'create',
  'update',
  'pause',
  'resume',
  'remove',
  'runNow',
  'preview',
  'markSeen',
  'rebind',
  'resolveDelivery',
]);
const fields = {
  create: 'name projectId schedule executor policy binding',
  update: 'name projectId schedule executor policy binding',
  preview: 'name projectId schedule executor policy binding',
  rebind: 'binding',
  markSeen: 'sessionId seenSeq gapId',
  resolveDelivery: 'deliveryId decision reason',
};
function requireThat(ok, status = 400) {
  if (!ok) throw Object.assign(new Error('Cron request rejected'), { status });
}
function keys(value, allowed) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value));
  requireThat(Object.keys(value).every((k) => allowed.split(' ').includes(k)));
}
function summarize(t) {
  const { intent, rootIdentity, configDigest, closedIncidents, checkpoint, actions, noticeHashes, ...data } = t;
  return structuredClone(data);
}
function initial(notices) {
  return {
    version: 1,
    tasks: [],
    pending: [],
    gaps: [],
    runs: [],
    receipts: [],
    audit: [],
    notices: notices.createNoticeSnapshot(),
  };
}
function load(directory, notices) {
  let db;
  try {
    db = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return initial(notices);
    throw e;
  }
  requireThat(
    db?.version === 1 &&
      db.notices?.schemaVersion === 1 &&
      ['tasks', 'pending', 'gaps', 'runs', 'receipts', 'audit'].every((k) => Array.isArray(db[k])),
    503,
  );
  requireThat(new Set(db.tasks.map((t) => t.id)).size === db.tasks.length, 503);
  for (const t of db.tasks) {
    requireThat(
      t.id &&
        t.schedule?.kind === 'interval' &&
        Number.isSafeInteger(t.schedule.seconds) &&
        t.schedule.seconds >= 60 &&
        Number.isSafeInteger(t.nextDueAt),
      503,
    );
    if (t.running) {
      const gap = db.gaps.find((g) => g.taskId === t.id);
      if (gap) {
        gap.count++;
        gap.lastDueAt = t.running.dueAt;
      } else db.gaps.push({ taskId: t.id, id: randomUUID(), dueAt: t.running.dueAt, count: 1 });
      db.runs.unshift({ ...t.running, result: 'unknown', reason: 'interrupted' });
      t.running = null;
    }
  }
  for (const d of db.pending) {
    requireThat(d.deliveryId && db.tasks.some((t) => t.id === d.taskId), 503);
    if (d.state === 'sending') d.state = 'unknown';
    d.retryAt = 0;
  }
  return db;
}

export function createEngine({ agentDir, directory, active, writable = active, capabilities, clock, persist }) {
  const { notices, adapter } = capabilities;
  const db = load(directory, notices);
  const probes = new Map(),
    sending = new Set(),
    inFlight = new Map();
  let config,
    storageError = false,
    configError = false,
    capacityError = false;
  const health = () => ({
    error: storageError ? 'storage' : configError ? 'configuration' : capacityError ? 'capacity' : null,
  });
  const available = () => active() && !storageError;
  function save() {
    requireThat(writable() && !storageError, 503);
    try {
      for (const task of db.tasks) {
        if (task.closedIncidents)
          task.closedIncidents = task.closedIncidents.filter((i) => db.pending.some((d) => d.incidentId === i.id));
      }
      db.receipts = db.receipts.filter((x) => x.at > clock() - day);
      db.audit = db.audit.slice(-100);
      if (Buffer.byteLength(JSON.stringify(db)) > 16 * 1024 * 1024) throw new Error('Snapshot full');
      persist(db);
    } catch {
      storageError = true;
      throw Object.assign(new Error('Storage paused'), { status: 503 });
    }
  }
  const agentEnabled = () => Boolean(config && typeof capabilities.runAgent === 'function');
  const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const projectKey = (cwd) => 'agent:' + digest(cwd).slice(0, 24);
  async function projects(source) {
    const list = Object.entries(config?.projects || {})
      .filter(([, p]) => !source || p.cwd === source.cwd)
      .map(([id, p]) => ({ id, cwd: p.cwd, probes: p.probes }));
    if (!agentEnabled()) return list;
    const paths = new Set(list.map((p) => p.cwd));
    const extra = source ? [source.cwd] : ((await capabilities.projectPaths?.().catch(() => [])) ?? []);
    for (const cwd of [...db.tasks.filter((t) => visible(t, source)).map((t) => t.cwd), ...extra]) {
      if (!cwd || paths.has(cwd)) continue;
      try {
        if (realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) continue;
        paths.add(cwd);
        list.push({ id: projectKey(cwd), cwd, probes: [] });
      } catch {
        /* An unavailable project must not hide healthy projects. */
      }
    }
    return list;
  }
  function resolve(t) {
    if (t.executor?.kind === 'agent') {
      requireThat(agentEnabled() && realpathSync(t.cwd) === t.cwd, 403);
      const st = statSync(t.cwd);
      requireThat(
        st.isDirectory() && (t.projectId === projectKey(t.cwd) || config.projects[t.projectId]?.cwd === t.cwd),
        403,
      );
      const e = t.executor;
      keys(e, 'kind prompt model githubRepo notionPages allowReplies');
      requireThat(
        typeof e.prompt === 'string' && e.prompt.trim() && e.prompt.length <= 4000 && !e.prompt.includes('\0'),
      );
      requireThat(
        e.model === undefined || (typeof e.model === 'string' && /^[\w.-]+\/[\w./:-]{1,160}$/.test(e.model)),
      );
      requireThat(
        e.githubRepo === undefined ||
          (typeof e.githubRepo === 'string' &&
            /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(e.githubRepo) &&
            !/\/\.{1,2}$/.test(e.githubRepo)),
      );
      requireThat(
        e.notionPages === undefined ||
          (Array.isArray(e.notionPages) &&
            e.notionPages.length <= 8 &&
            e.notionPages.every(
              (p) =>
                typeof p === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(p),
            )),
      );
      requireThat(e.allowReplies === undefined || typeof e.allowReplies === 'boolean');
      requireThat(!e.allowReplies || e.githubRepo || e.notionPages?.length);
      return { digest: digest([t.cwd, st.dev, st.ino, e]) };
    }
    requireThat(config && Object.hasOwn(config.projects, t.projectId), 403);
    const project = config.projects[t.projectId];
    requireThat(realpathSync(project.cwd) === t.cwd, 403);
    return resolveProbe(config, t.projectId, t.executor);
  }
  function refresh() {
    try {
      requireThat(loadToolkit(agentDir).status !== 'invalid');
      const next = loadConfig(agentDir);
      requireThat(next.enabled === true);
      config = next;
      configError = false;
    } catch {
      // Fail closed while the entire catalog is unavailable. A later valid
      // catalog rechecks each digest before any new work may start.
      config = undefined;
      configError = true;
      for (const controller of probes.values()) controller.abort();
      return;
    }
    let dirty = false;
    for (const t of db.tasks) {
      let valid = false;
      try {
        valid = resolve(t).digest === t.configDigest;
      } catch {
        /* revoked */
      }
      if (!valid) {
        probes.get(t.id)?.abort();
        if (!t.revoked) {
          t.enabled = false;
          t.revoked = true;
          t.revision++;
          dirty = true;
        }
      }
    }
    if (dirty) save();
  }
  const add = (task, runId, events) => {
    for (const event of events) {
      const backlog = db.pending.filter((d) => d.taskId === task.id && d.state === 'pending');
      if (backlog.length >= 100) {
        const tail = backlog.at(-1);
        // Link current incidents to the single summary. Closed incidents no
        // longer need reminders, so aliases stay bounded by the two live ones.
        const live = [task.incident, task.checkFailure].filter(Boolean);
        tail.related = [...new Set([...(tail.related || []), event.incidentId])].filter((id) =>
          live.some((item) => item.id === id),
        );
        for (const item of live) {
          if (tail.related.includes(item.id))
            item.deliveries[task.bindingGeneration].firstDeliveryId ??= tail.deliveryId;
        }
        tail.count = (tail.count || 1) + 1;
        tail.content = `${task.name} · ${new Date(tail.createdAt).toISOString()} 起积压 ${tail.count} 条通知 · ${event.content}`;
        continue;
      }
      const deliveryId = randomUUID();
      const incident = [task.incident, task.checkFailure].find((i) => i?.id === event.incidentId);
      const generation = incident?.deliveries[task.bindingGeneration];
      if (generation) generation.firstDeliveryId ??= deliveryId;
      db.pending.push({
        ...event,
        deliveryId,
        taskId: task.id,
        runId,
        createdAt: clock(),
        state: 'pending',
        attempts: 0,
        retryAt: 0,
      });
    }
  };
  function replaceBinding(t, runId, current) {
    for (const event of replacement(t, clock())) {
      const match = db.pending.find(
        (d) =>
          d.taskId === t.id &&
          (d === current || d.state === 'pending') &&
          (d.incidentId === event.incidentId || d.related?.includes(event.incidentId)),
      );
      if (!match) {
        add(t, runId, [event]);
        continue;
      }
      const incident = [t.incident, t.checkFailure].find((item) => item?.id === event.incidentId);
      if (incident) incident.deliveries[t.bindingGeneration].firstDeliveryId = match.deliveryId;
    }
  }
  function record(t, run, outcome) {
    const { checkpoint, notice, ...summary } = outcome;
    const row = { ...run, ...summary, finishedAt: clock() };
    row.durationMs = row.finishedAt - run.startedAt;
    t.running = null;
    t.lastRun = row;
    let count = 0;
    db.runs = [row, ...db.runs].filter((x) => x.taskId !== t.id || ++count <= 100);
    if (!t.revoked && !configError) {
      const events = observe(t, row);
      if (row.result === 'healthy') {
        for (const d of db.pending) {
          if (
            d.taskId !== t.id ||
            d.state !== 'pending' ||
            d.recoveredAt ||
            d.kind === 'recovery' ||
            d.kind === 'agent'
          )
            continue;
          d.recoveredAt = row.finishedAt;
          d.content += ` · 已于 ${new Date(row.finishedAt).toISOString()} 恢复`;
          const i = events.findIndex((e) => e.kind === 'recovery' && e.incidentId === d.incidentId);
          if (i >= 0) events.splice(i, 1);
        }
      }
      if (t.executor.kind === 'agent' && row.result === 'healthy') {
        if (checkpoint !== undefined) t.checkpoint = checkpoint;
        if (notice) {
          const key = digest(notice.trim());
          if (!t.noticeHashes?.includes(key)) {
            events.push({ kind: 'agent', incidentId: row.runId, content: t.name + ' · ' + notice.trim() });
            t.noticeHashes = [key, ...(t.noticeHashes || [])].slice(0, 100);
            row.notified = true;
          }
        }
      }
      add(t, row.runId, events);
    }
    save();
    return row;
  }
  function begin(t, slot) {
    t.running = {
      taskId: t.id,
      runId: randomUUID(),
      revision: t.revision,
      scheduleGeneration: t.scheduleGeneration,
      startedAt: clock(),
      ...slot,
    };
  }
  async function agent(t, controller) {
    const runId = t.running.runId;
    const timeout = setTimeout(() => controller.abort(), 120000);
    let reservations = 0;
    try {
      const result = await capabilities.runAgent(
        {
          cwd: t.cwd,
          runId,
          executor: structuredClone(t.executor),
          checkpoint: t.checkpoint,
          actions: [...(t.actions || [])],
          async notion(tool, args, signal) {
            const page = String(args.page_id ?? '')
              .replaceAll('-', '')
              .toLowerCase();
            requireThat(
              writable() &&
                t.running?.runId === runId &&
                !controller.signal.aborted &&
                loadToolkit(agentDir).modules.mcp &&
                t.executor.notionPages?.some((id) => id.replaceAll('-', '').toLowerCase() === page),
              403,
            );
            if (tool === 'notion-create-comment')
              requireThat(
                t.enabled && t.executor.allowReplies === true && args.reply_to_comment_id && !args.discussion_id,
                403,
              );
            return cronNotion(
              agentDir,
              capabilities.getPackageDir,
              tool,
              args,
              AbortSignal.any([controller.signal, signal]),
            );
          },
          reserve(key) {
            requireThat(
              writable() &&
                !controller.signal.aborted &&
                t.running?.runId === runId &&
                t.enabled &&
                t.executor.allowReplies === true &&
                resolve(t).digest === t.configDigest,
              403,
            );
            requireThat(typeof key === 'string' && key.length > 0 && key.length <= 256);
            const ledger = (t.actions ??= []);
            requireThat(!ledger.includes(key) && ledger.length < 4096 && ++reservations <= 5, 409);
            ledger.push(key);
            save();
          },
        },
        controller.signal,
      );
      requireThat(!controller.signal.aborted && ['healthy', 'error'].includes(result.result));
      requireThat(typeof result.reason === 'string' && /^[a-z0-9_]{1,80}$/.test(result.reason));
      for (const k of ['checkpoint', 'notice'])
        requireThat(result[k] === undefined || (typeof result[k] === 'string' && result[k].length <= 4000));
      const tokens = result.usage?.tokens;
      return {
        result: result.result,
        reason: result.reason,
        checkpoint: result.checkpoint,
        notice: result.notice,
        ...(Number.isSafeInteger(tokens) ? { usage: { tokens } } : {}),
      };
    } catch {
      return { result: 'error', reason: controller.signal.aborted ? 'agent_interrupted' : 'agent_failed' };
    } finally {
      clearTimeout(timeout);
    }
  }
  async function execute(t, preview = false) {
    const controller = new AbortController();
    const key = t.id;
    probes.set(key, controller);
    try {
      const target = resolve(t);
      requireThat(target.digest === t.configDigest && available(), 409);
      const out =
        t.executor.kind === 'agent'
          ? await agent(t, controller)
          : await runProbe(target, controller.signal).catch(() => ({
              result: 'error',
              reason: 'probe_failed',
            }));
      if (preview) return out;
      if (!writable() || storageError) return;
      refresh();
      return record(t, t.running, out);
    } finally {
      probes.delete(key);
    }
  }
  function prune() {
    const n = db.notices;
    const seen = new Map(n.seen.map((x) => [x.sessionId, x.seenSeq]));
    const live = new Set(db.tasks.map((t) => t.notificationSessionId));
    for (const d of db.pending) live.add(d.targetId);
    n.notices = n.notices.filter((x) => x.noticeSeq > (seen.get(x.sessionId) || 0));
    n.seen = n.seen.filter((x) => live.has(x.sessionId) || n.notices.some((r) => r.sessionId === x.sessionId));
  }
  async function send(t, d) {
    sending.add(t.id);
    const generation = t.bindingGeneration;
    d.attempts++;
    try {
      let receipt;
      try {
        receipt = await adapter.dispatch(t, d, save);
      } catch {
        receipt = { state: ['sending', 'unknown'].includes(d.state) ? 'unknown' : 'unsent' };
      }
      if (!writable() || storageError) return;
      if (generation !== t.bindingGeneration) {
        t.revision++;
        replaceBinding(t, d.runId, d);
      }
      if (
        receipt.state === 'unknown' &&
        d.generation === t.bindingGeneration &&
        d.targetId === t.notificationSessionId &&
        !t.intent &&
        !t.replaceMissing &&
        (await adapter.missing?.(t))
      ) {
        t.replaceMissing = true;
        // Keep the uncertain receipt on the old destination. A new notification
        // will go through the adapter's second check before any publication.
        const next = { ...t, bindingGeneration: t.bindingGeneration + 1 };
        add(next, d.runId, replacement(next, clock()));
      }
      if (receipt.state === 'delivered') {
        db.notices = notices.updateNoticeSnapshot(db.notices, {
          deliveryId: d.deliveryId,
          sessionId: d.targetId,
          entryId: receipt.entryId,
        });
        if (d.kind !== 'recovery') delivered(t, d.incidentId, d.generation, clock());
        for (const related of d.related || []) delivered(t, related, d.generation, clock());
        if (d.generation === t.bindingGeneration) delete t.replaceMissing;
        db.pending = db.pending.filter((x) => x !== d);
        db.audit.push({ deliveryId: d.deliveryId, entryId: receipt.entryId, at: clock(), state: 'delivered' });
      } else {
        d.state = receipt.state === 'unknown' ? 'unknown' : 'pending';
        d.retryAt = clock() + (d.state === 'unknown' ? 900000 : ([10000, 60000, 300000][d.attempts - 1] ?? 900000));
      }
      save();
    } finally {
      sending.delete(t.id);
    }
  }
  let lastTick = 0;
  async function tick() {
    if (!available()) return;
    lastTick = clock();
    refresh();
    if (!config) return;
    const jobs = [];
    const limit = config.maxConcurrency ?? 4;
    const advanced = db.tasks.some((t) => t.enabled && t.nextDueAt <= clock());
    const due = claim(
      db.tasks.filter((t) => !probes.has(t.id) || t.running),
      clock(),
      Math.max(0, limit - probes.size),
    );
    const selected = due.map((slot) => {
      const t = db.tasks.find((x) => x.id === slot.taskId);
      begin(t, slot);
      return t;
    });
    if (due.length || advanced) save();
    for (const t of selected) jobs.push(execute(t));
    capacityError = false;
    const blocked = new Set(sending);
    for (const d of db.pending) {
      if (blocked.has(d.taskId) || sending.size >= limit) continue;
      if (d.state !== 'unknown') blocked.add(d.taskId);
      if (d.retryAt > clock()) continue;
      const t = db.tasks.find((t) => t.id === d.taskId);
      if (!t || t.revoked) continue;
      const unknown = db.pending.filter((x) => x.state === 'unknown');
      if (
        db.notices.notices.length + sending.size >= 4096 ||
        (d.state !== 'unknown' &&
          (unknown.length + sending.size >= 1024 || unknown.filter((x) => x.taskId === t.id).length >= 32))
      ) {
        capacityError = true;
        continue;
      }
      blocked.add(d.taskId);
      jobs.push(send(t, d));
    }
    const results = await Promise.allSettled(jobs);
    if (results.some((x) => x.status === 'rejected') && available()) storageError = true;
  }
  function visible(t, source) {
    return !source || t.cwd === source.cwd;
  }
  async function read(action, input, source) {
    const tasks = db.tasks.filter((t) => visible(t, source));
    const ids = new Set(tasks.map((t) => t.id));
    const unread = source ? [] : notices.listNotices(db.notices, 'owner');
    const gaps = db.gaps.filter((g) => ids.has(g.taskId));
    const pending = db.pending.filter((d) => ids.has(d.taskId));
    if (action === 'listNotices') return { unread, pending, gaps, health: health() };
    if (action === 'list')
      return {
        tasks: tasks.map(summarize),
        unread,
        gaps,
        pending,
        health: health(),
        agentEnabled: agentEnabled(),
        projects: await projects(source),
      };
    const t = tasks.find((x) => x.id === input.id);
    requireThat(t, 404);
    return action === 'get' ? summarize(t) : { runs: db.runs.filter((x) => x.taskId === t.id) };
  }
  async function binding(t, b, source) {
    keys(b, 'mode sessionId');
    requireThat(['auto', 'source', 'session'].includes(b.mode));
    const id = b.mode === 'source' ? source?.sessionId : b.mode === 'session' ? b.sessionId : undefined;
    if (b.mode !== 'auto') requireThat(typeof id === 'string' && id.length);
    const rootIdentity = id ? await adapter.validate(id, t.cwd) : undefined;
    return {
      notificationSessionId: id,
      rootIdentity,
      bindingGeneration: t.bindingGeneration + 1,
      intent: undefined,
    };
  }
  async function mutate(action, input, source, commit) {
    requireThat(config && available(), 503);
    keys(input, 'requestId id revision ' + (fields[action] || ''));
    if (action === 'markSeen') {
      requireThat(!source, 403);
      if (input.gapId) db.gaps = db.gaps.filter((x) => x.id !== input.gapId);
      else {
        requireThat(
          typeof input.sessionId === 'string' && Number.isSafeInteger(input.seenSeq) && input.seenSeq > 0,
        );
        try {
          db.notices = notices.markSeen(db.notices, 'owner', input.sessionId, input.seenSeq);
        } catch {
          requireThat(db.notices.seen.some((x) => x.sessionId === input.sessionId && x.seenSeq >= input.seenSeq));
        }
        prune();
      }
      return commit({ ok: true });
    }
    const creating = action === 'create' || (action === 'preview' && !input.id);
    const t = creating
      ? { id: randomUUID(), revision: 0, bindingGeneration: 0, scheduleGeneration: 0, enabled: true }
      : db.tasks.find((x) => x.id === input.id && visible(x, source));
    requireThat(t, 404);
    if (action === 'preview' && input.revision == null) input.revision = t.revision;
    const revision = t.revision;
    const check = () => {
      requireThat(available(), 503);
      requireThat(
        creating || (db.tasks.includes(t) && input.revision === t.revision && revision === t.revision),
        409,
      );
      requireThat(!sending.has(t.id), 409);
    };
    check();
    const outstanding = () => db.pending.filter((d) => d.taskId === t.id);
    if (action === 'pause' || action === 'resume') {
      requireThat(action === 'pause' || !t.revoked, 409);
      if (!t.enabled && action === 'resume')
        t.nextDueAt =
          t.anchorAt +
          (Math.floor((clock() - t.anchorAt) / (1000 * t.schedule.seconds)) + 1) * 1000 * t.schedule.seconds;
      t.enabled = action === 'resume';
      if (!t.enabled && t.executor.kind === 'agent') probes.get(t.id)?.abort();
      t.queued = null;
    } else if (action === 'remove') {
      requireThat(!t.running && !outstanding().length, 409);
      db.tasks = db.tasks.filter((x) => x !== t);
      db.runs = db.runs.filter((x) => x.taskId !== t.id);
      db.gaps = db.gaps.filter((x) => x.taskId !== t.id);
      prune();
      return commit({ removed: t.id });
    } else if (action === 'resolveDelivery') {
      const d = outstanding().find((x) => x.deliveryId === input.deliveryId);
      requireThat(d && typeof input.reason === 'string' && input.reason.trim() && input.reason.length <= 200);
      if (input.decision === 'close') db.pending = db.pending.filter((x) => x !== d);
      else {
        requireThat(input.decision === 'retry' && d.state === 'pending', 409);
        d.retryAt = 0;
      }
      db.audit.push({ at: clock(), decision: input.decision, deliveryId: d.deliveryId, reason: input.reason });
    } else if (action === 'rebind') {
      const changed = await binding(t, input.binding, source);
      check();
      requireThat(!t.intent && !t.revoked, 409);
      Object.assign(t, changed);
      replaceBinding(t, t.lastRun?.runId);
      for (const d of outstanding().filter((x) => x.state === 'pending'))
        Object.assign(d, { targetId: undefined, generation: undefined, retryAt: 0 });
    } else if (action === 'runNow') {
      requireThat(!t.running && !probes.has(t.id) && !t.revoked && probes.size < (config.maxConcurrency ?? 4), 409);
      begin(t, { dueAt: clock(), manual: true });
      const ack = commit({ runId: t.running.runId });
      if (t.executor.kind === 'agent') {
        void execute(t).catch(() => {
          storageError = true;
        });
      } else await execute(t);
      return ack;
    } else {
      const name = input.name ?? t.name,
        projectId = input.projectId ?? t.projectId;
      requireThat(
        typeof name === 'string' && name.trim().length && name.length <= 100 && !/[\x00-\x1f]/.test(name),
      );
      requireThat(typeof projectId === 'string', 403);
      const selected =
        (input.executor ?? t.executor)?.kind === 'agent'
          ? (await projects(source)).find((p) => p.id === projectId)
          : Object.hasOwn(config.projects, projectId)
            ? config.projects[projectId]
            : undefined;
      requireThat(selected, 403);
      const cwd = realpathSync(selected.cwd);
      requireThat((creating || projectId === t.projectId) && (!source || source.cwd === cwd), 403);
      const schedule = input.schedule ?? t.schedule,
        executor = input.executor ?? t.executor;
      const policy = {
        notify: 'on_change',
        recovery: false,
        repeatAfterSeconds: null,
        ...t.policy,
        ...input.policy,
      };
      keys(policy, 'notify recovery repeatAfterSeconds');
      requireThat(
        policy.notify === 'on_change' &&
          typeof policy.recovery === 'boolean' &&
          (policy.repeatAfterSeconds === null ||
            (Number.isSafeInteger(policy.repeatAfterSeconds) && policy.repeatAfterSeconds >= 60)),
      );
      keys(schedule, 'kind seconds');
      requireThat(
        schedule.kind === 'interval' &&
          Number.isSafeInteger(schedule.seconds) &&
          schedule.seconds >= (executor?.kind === 'agent' ? 600 : 60) &&
          schedule.seconds <= 31536000,
      );
      const next = { ...t, projectId, cwd, name: name.trim(), schedule, executor, policy };
      try {
        next.configDigest = resolve(next).digest;
      } catch {
        throw Object.assign(new Error('Invalid check'), { status: 400 });
      }
      if (action === 'preview') {
        requireThat(executor.kind !== 'agent');
        requireThat(!t.running && !probes.has(t.id) && probes.size < (config.maxConcurrency ?? 4), 409);
        const result = await execute(next, true);
        return commit(result);
      }
      if (creating || input.binding)
        Object.assign(next, await binding(next, input.binding ?? { mode: source ? 'source' : 'auto' }, source));
      check();
      requireThat(
        !t.running &&
          (!outstanding().length || (t.revoked && !input.binding && t.configDigest === next.configDigest)) &&
          !t.intent,
        409,
      );
      if (creating || schedule.seconds !== t.schedule.seconds) {
        next.anchorAt = clock();
        next.nextDueAt = next.anchorAt + schedule.seconds * 1000;
        next.scheduleGeneration++;
      }
      if (t.configDigest !== next.configDigest)
        Object.assign(next, {
          checkpoint: undefined,
          noticeHashes: undefined,
          incident: null,
          checkFailure: null,
          lastRun: null,
          businessStatus: 'unknown',
          executorStatus: 'ok',
        });
      Object.assign(t, next, { revoked: false });
      if (creating) db.tasks.push(t);
    }
    t.revision++;
    return commit(summarize(t));
  }
  function call(action, input, source) {
    if (reads.has(action)) return read(action, input, source);
    requireThat(changes.has(action) && !storageError, 503);
    const key = input.requestId;
    requireThat(typeof key === 'string' && /^[\w:.-]{1,160}$/.test(key));
    const hash = createHash('sha256')
      .update(JSON.stringify([action, input, source]))
      .digest('hex');
    const prior = db.receipts.find((x) => x.key === key) || inFlight.get(key);
    if (prior) {
      requireThat(prior.hash === hash, 409);
      return prior.result;
    }
    refresh();
    function commit(result) {
      db.receipts.push({ key, at: clock(), hash, result });
      db.audit.push({ at: clock(), action, taskId: input.id || result.id });
      save();
      return result;
    }
    const result = mutate(action, input, source, commit).finally(() => inFlight.delete(key));
    inFlight.set(key, { hash, result });
    return result;
  }
  if (active()) {
    refresh();
    save();
  }
  return {
    tick,
    call,
    activeExecutions: () => probes.size,
    health: () => ({ ...health(), lastTick }),
    failure() {
      storageError = true;
    },
    stop() {
      for (const c of probes.values()) c.abort();
    },
  };
}
