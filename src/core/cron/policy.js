// capacity is the number of free execution slots. The caller claims and sets
// running in the same transaction, and clears queued on pause or reschedule.
export function claim(tasks, now, capacity) {
  let order = 0;
  for (const task of tasks) {
    if (!task.enabled || task.queued?.scheduleGeneration !== task.scheduleGeneration) {
      if (task.queued) task.queued = null;
    }
    order = Math.max(order, task.queued?.order ?? 0);
  }

  const waiting = [];
  const enabled = tasks.filter((task) => task.enabled).sort((a, b) => a.nextDueAt - b.nextDueAt);
  for (const task of enabled) {
    if (task.nextDueAt <= now) {
      const interval = task.schedule.seconds * 1000;
      const dueAt = task.anchorAt + Math.floor((now - task.anchorAt) / interval) * interval;
      const missed = (dueAt - task.nextDueAt) / interval;
      const previous = task.queued;
      task.nextDueAt = dueAt + interval;
      task.queued = {
        dueAt,
        skipped: missed + (previous ? previous.skipped + 1 : 0),
        scheduleGeneration: task.scheduleGeneration,
        queuedAt: previous?.queuedAt ?? now,
        order: previous?.order ?? ++order,
      };
    }
    if (!task.queued) continue;
    if (task.running) {
      const { dueAt, skipped, scheduleGeneration } = task.queued;
      task.skippedBusy = (task.skippedBusy ?? 0) + skipped + 1;
      task.lastSkippedBusy = { dueAt, skipped, scheduleGeneration, status: 'skipped_busy' };
      task.queued = null;
    } else {
      waiting.push(task);
    }
  }

  waiting.sort((a, b) => a.queued.order - b.queued.order);
  return waiting.slice(0, Math.max(0, capacity)).map((task) => {
    const { dueAt, skipped } = task.queued;
    task.queued = null;
    return { taskId: task.id, dueAt, skipped };
  });
}

function newIncident(run, kind) {
  return {
    id: `${kind}:${run.runId}`,
    kind,
    firstAt: run.finishedAt,
    lastAt: run.finishedAt,
    count: 0,
    reason: run.reason,
    closedAt: null,
    deliveries: {},
  };
}

function updateIncident(incident, run) {
  incident.lastAt = run.finishedAt;
  incident.reason = run.reason;
  incident.count++;
}

function notice(task, incident, kind, now) {
  const titles = {
    unhealthy: '检查异常',
    error: '无法检查',
    repeat: '故障持续',
    replacement: incident.kind === 'error' ? '检查仍未恢复' : '故障持续（替代会话）',
    recovery: '检查恢复正常',
  };
  const time = new Date(incident.lastAt).toISOString();
  const since = new Date(incident.firstAt).toISOString();
  const endAt = kind === 'recovery' ? now : incident.lastAt;
  const duration = Math.max(0, (endAt - incident.firstAt) / 1000);
  const observation =
    kind === 'recovery'
      ? `恢复观测时间：${new Date(now).toISOString()}；最后异常：${time}；现象：${incident.reason}`
      : `最近观测时间：${time}；现象：${incident.reason}`;
  return {
    kind,
    incidentId: incident.id,
    content: `${titles[kind]}：${task.name}\n${observation}\n首次异常：${since}；持续时间：${duration} 秒（截至${new Date(endAt).toISOString()}）\n任务详情：/cron ${task.id}`,
  };
}

// The outbox owns delivery IDs and detailed delivery states. A generation
// entry reserves its first notice at enqueue time, even before a target exists.
function firstNotice(task, incident, kind, now) {
  const generation = task.bindingGeneration;
  if (incident.deliveries[generation]) return [];
  incident.deliveries[generation] = {
    firstDeliveryId: null,
    firstDeliveryState: 'pending',
    lastDeliveredAt: null,
    pending: true,
  };
  return [notice(task, incident, kind, now)];
}

function closeIncident(task, field, now) {
  const incident = task[field];
  if (!incident) return null;
  incident.closedAt = now;
  (task.closedIncidents ??= []).push(incident);
  task[field] = null;
  return incident;
}

// Call once per committed run, in completion order. A replay of the most
// recently observed run is harmless. The caller deduplicates older run IDs.
export function observe(task, run) {
  if (!['healthy', 'unhealthy', 'error'].includes(run.result)) {
    throw new Error(`Invalid cron result: ${run.result}`);
  }
  if (task.lastObservedRunId === run.runId) return [];
  task.lastObservedRunId = run.runId;
  task.businessStatus ??= 'unknown';
  task.incident ??= null;
  task.checkFailure ??= null;

  if (run.result === 'error') {
    task.executorStatus = 'error';
    const kind = task.checkFailure ? 'replacement' : 'error';
    task.checkFailure ??= newIncident(run, 'error');
    updateIncident(task.checkFailure, run);
    return firstNotice(task, task.checkFailure, kind, run.finishedAt);
  }

  task.executorStatus = 'ok';
  closeIncident(task, 'checkFailure', run.finishedAt);
  task.businessStatus = run.result;
  if (run.result === 'healthy') {
    const incident = closeIncident(task, 'incident', run.finishedAt);
    // The caller uses the closed incident to merge a definitely unsent first
    // notice, or defer a recovery candidate until an unknown send is resolved.
    return incident && task.policy.recovery ? [notice(task, incident, 'recovery', run.finishedAt)] : [];
  }

  const kind = task.incident ? 'replacement' : 'unhealthy';
  task.incident ??= newIncident(run, 'unhealthy');
  const incident = task.incident;
  updateIncident(incident, run);
  const generation = incident.deliveries[task.bindingGeneration];
  if (!generation) return firstNotice(task, incident, kind, run.finishedAt);
  const repeat = task.policy.repeatAfterSeconds;
  if (
    repeat != null &&
    generation.firstDeliveryState === 'delivered' &&
    !generation.pending &&
    run.finishedAt - generation.lastDeliveredAt >= repeat * 1000
  ) {
    generation.pending = true;
    return [notice(task, incident, 'repeat', run.finishedAt)];
  }
  return [];
}

// Only report confirmed first/replacement/repeat deliveries here. The outbox
// deduplicates by delivery ID before calling, including when a repeat is pending.
// Keep closed incidents while the outbox still references them.
export function delivered(task, incidentId, generation, now) {
  const incident = [task.incident, task.checkFailure, ...(task.closedIncidents ?? [])].find(
    (item) => item?.id === incidentId,
  );
  const state = incident?.deliveries[generation];
  if (!state?.pending) return;
  state.firstDeliveryState = 'delivered';
  state.lastDeliveredAt = Math.max(state.lastDeliveredAt ?? now, now);
  state.pending = false;
}

// Call after confirming the old target is gone and incrementing the binding
// generation. The caller preserves old outbox items and commits atomically.
export function replacement(task, now) {
  const notices = [];
  for (const incident of [task.incident, task.checkFailure]) {
    if (incident) notices.push(...firstNotice(task, incident, 'replacement', now));
  }
  return notices;
}
