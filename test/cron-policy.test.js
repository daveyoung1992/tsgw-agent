import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claim, observe, delivered, replacement } from '../src/core/cron/policy.js';

const minute = 60_000;
const interval = 10 * minute;
function task(id = 'a', anchorAt = 0, seconds = 600) {
  return {
    id,
    name: `Service ${id}`,
    enabled: true,
    anchorAt,
    nextDueAt: anchorAt + seconds * 1000,
    schedule: { kind: 'interval', seconds },
    scheduleGeneration: 1,
    running: null,
    bindingGeneration: 1,
    policy: { notify: 'on_change', recovery: false, repeatAfterSeconds: null },
  };
}

const run = (runId, result, finishedAt, reason = result) => ({ runId, result, finishedAt, reason });
const copy = (value) => JSON.parse(JSON.stringify(value));

function slot(taskId, dueAt, skipped = 0) {
  return { taskId, dueAt, skipped };
}

test('30 days of interval claims stay anchored through slow completion and repeated ticks', () => {
  const a = task('a', 123);
  for (let i = 1; i <= 4320; i++) {
    const due = a.anchorAt + i * interval;
    assert.deepEqual(claim([a], due - 1, 1), []);
    assert.deepEqual(claim([a], due + 100, 1), [slot('a', due)]);
    a.running = { dueAt: due };
    assert.deepEqual(claim([a], due + 100, 0), []);
    assert.equal(a.nextDueAt, due + interval);
    a.running = null;
    assert.deepEqual(claim([a], due + 3 * minute, 1), []);
  }
});

test('restart after sleeping only claims latest slot and rollback never reclaims it', () => {
  const a = task('a', 600 * minute);
  assert.deepEqual(claim([a], 610 * minute, 1), [slot('a', 610 * minute)]);
  const restarted = copy(a);
  assert.deepEqual(claim([restarted], 646 * minute, 1), [slot('a', 640 * minute, 2)]);
  assert.equal(restarted.nextDueAt, 650 * minute);
  assert.deepEqual(claim([restarted], 625 * minute, 1), []);
  assert.deepEqual(claim([restarted], 640 * minute, 1), []);
  assert.deepEqual(claim([restarted], 650 * minute, 1), [slot('a', 650 * minute)]);
});

test('full capacity retains first queue position, coalesces latest slot and persists counts', () => {
  const a = task('a');
  const b = task('b', 5 * minute);
  assert.deepEqual(claim([b, a], interval, 0), []);
  assert.deepEqual(claim([b, a], 15 * minute, 0), []);
  assert.deepEqual(claim([b, a], 20 * minute, 0), []);
  assert.equal(a.queued.queuedAt, interval);
  assert.equal(a.queued.skipped, 1);
  const restored = copy([b, a]);
  assert.deepEqual(claim(restored, 20 * minute, 1), [slot('a', 20 * minute, 1)]);
  assert.deepEqual(claim(restored, 20 * minute, 1), [slot('b', 15 * minute)]);
  assert.deepEqual(claim(restored, 20 * minute, 2), []);
});

test('waiting tasks retain FIFO order even if a new task is due after clock rollback', () => {
  const a = task('a');
  assert.deepEqual(claim([a], 30 * minute, 0), []);
  const b = task('b');
  assert.deepEqual(claim([b, a], 15 * minute, 1), [slot('a', 30 * minute, 2)]);
  assert.deepEqual(claim([a, b], 15 * minute, 1), [slot('b', interval)]);
  assert.equal(a.nextDueAt, 40 * minute);
});

test('running tasks skip overlaps and cannot retain work for an immediate catch-up', () => {
  const a = task();
  a.running = { runId: 'manual' };
  assert.deepEqual(claim([a], 30 * minute, 2), []);
  assert.equal(a.skippedBusy, 3);
  assert.deepEqual(a.lastSkippedBusy, {
    dueAt: 30 * minute,
    skipped: 2,
    scheduleGeneration: 1,
    status: 'skipped_busy',
  });
  assert.deepEqual(claim([a], 30 * minute, 2), []);
  assert.equal(a.skippedBusy, 3);
  a.running = null;
  assert.deepEqual(claim([a], 39 * minute, 1), []);
  assert.deepEqual(claim([a], 40 * minute, 1), [slot('a', 40 * minute)]);
});

test('pause, schedule generation change and manual execution invalidate waiting work', () => {
  const a = task('a');
  const b = task('b');
  const c = task('c');
  assert.deepEqual(claim([a, b, c], interval, 0), []);
  a.enabled = false;
  b.scheduleGeneration++;
  b.anchorAt = 11 * minute;
  b.nextDueAt = b.anchorAt + interval;
  c.running = { runId: 'manual' };
  assert.deepEqual(claim([a, b, c], 11 * minute, 3), []);
  for (const item of [a, b, c]) assert.equal(item.queued, null);
  assert.equal(c.skippedBusy, 1);
  assert.equal(a.nextDueAt, 20 * minute);
  a.enabled = true;
  a.nextDueAt = 30 * minute; // resume at next future anchor slot
  assert.deepEqual(claim([a, b, c], 21 * minute, 3), [slot('b', 21 * minute)]);
});

test('only unhealthy transitions notify by default; recovery is optional', () => {
  for (const recovery of [false, true]) {
    const a = task();
    a.policy.recovery = recovery;
    const notices = [];
    for (const [i, result] of ['healthy', 'unhealthy', 'unhealthy', 'healthy', 'unhealthy'].entries()) {
      const current = observe(a, run(`r${i}`, result, (i + 1) * interval));
      notices.push(...current);
      for (const item of current) {
        if (item.kind === 'unhealthy') delivered(a, item.incidentId, 1, (i + 1) * interval);
      }
    }
    assert.deepEqual(
      notices.map((n) => n.kind),
      recovery ? ['unhealthy', 'recovery', 'unhealthy'] : ['unhealthy', 'unhealthy'],
    );
    assert.notEqual(notices[0].incidentId, notices.at(-1).incidentId);
    assert.equal(a.closedIncidents[0].count, 2);
    assert.equal(a.closedIncidents[0].closedAt, 4 * interval);
    assert.equal(a.businessStatus, 'unhealthy');
    assert.match(notices[0].content, /Service a/);
    assert.match(notices[0].content, /\/cron a/);
    assert.match(notices[0].content, /1970-01-01T00:20:00.000Z/);
    if (recovery) assert.equal(notices[1].incidentId, notices[0].incidentId);
  }
});

test('check errors are independent and never imply business health or business recovery', () => {
  const a = task();
  a.policy.recovery = true;
  const [failure] = observe(a, run('e1', 'error', interval, 'missing credential'));
  assert.equal(failure.kind, 'error');
  assert.equal(a.businessStatus, 'unknown');
  assert.equal(a.executorStatus, 'error');
  assert.deepEqual(observe(a, run('e2', 'error', 2 * interval)), []);
  assert.equal(a.checkFailure.count, 2);
  const [fault] = observe(a, run('u1', 'unhealthy', 3 * interval));
  assert.equal(a.checkFailure, null);
  assert.equal(a.executorStatus, 'ok');
  assert.equal(a.businessStatus, 'unhealthy');
  const [nextFailure] = observe(a, run('e3', 'error', 4 * interval));
  assert.notEqual(nextFailure.incidentId, failure.incidentId);
  assert.equal(a.incident.id, fault.incidentId);
  assert.equal(a.incident.count, 1);
  assert.equal(a.incident.lastAt, 3 * interval);
  assert.equal(a.businessStatus, 'unhealthy');
  const [recovery] = observe(a, run('h1', 'healthy', 5 * interval));
  assert.equal(recovery.kind, 'recovery');
  assert.equal(recovery.incidentId, fault.incidentId);
  assert.equal(a.incident, null);
  assert.equal(a.checkFailure, null);
  assert.equal(a.businessStatus, 'healthy');
  assert.deepEqual(observe(a, run('h2', 'healthy', 6 * interval)), []);
});

test('repeats start at confirmed receipt, suppress pending repeats and survive serialization', () => {
  let a = task();
  a.policy.repeatAfterSeconds = 600;
  const initial = run('u1', 'unhealthy', interval);
  const [first] = observe(a, initial);
  assert.deepEqual(observe(a, initial), []);
  assert.equal(a.incident.count, 1);
  assert.deepEqual(observe(a, run('u2', 'unhealthy', 20 * interval)), []);
  a = copy(a);
  const receiptAt = 21 * interval;
  delivered(a, first.incidentId, 1, receiptAt);
  delivered(a, first.incidentId, 1, receiptAt + minute); // duplicate acknowledgement
  assert.equal(a.incident.deliveries[1].lastDeliveredAt, receiptAt);
  assert.deepEqual(observe(a, run('u3', 'unhealthy', receiptAt + interval - 1)), []);
  const [repeat] = observe(a, run('u4', 'unhealthy', receiptAt + interval));
  assert.equal(repeat.kind, 'repeat');
  assert.equal(repeat.incidentId, first.incidentId);
  assert.deepEqual(observe(a, run('u5', 'unhealthy', 24 * interval)), []);
  delivered(a, first.incidentId, 1, 24 * interval);
  assert.deepEqual(observe(a, run('u6', 'unhealthy', 23 * interval)), []);
  assert.equal(a.incident.deliveries[1].lastDeliveredAt, 24 * interval);
  assert.equal(observe(a, run('u7', 'unhealthy', 25 * interval))[0].kind, 'repeat');
});

test('target replacement deduplicates per generation and isolates late acknowledgements', () => {
  const a = task();
  a.policy.repeatAfterSeconds = 600;
  const [first] = observe(a, run('u1', 'unhealthy', interval, 'HTTP 503'));
  observe(a, run('u2', 'unhealthy', 2 * interval, 'timeout'));
  assert.deepEqual(replacement(a, 3 * interval), []);
  a.bindingGeneration++;
  const [notice] = replacement(a, 3 * interval);
  assert.equal(notice.kind, 'replacement');
  assert.equal(notice.incidentId, first.incidentId);
  assert.match(notice.content, /timeout/);
  assert.match(notice.content, /1970-01-01T00:20:00.000Z/);
  assert.deepEqual(replacement(a, 4 * interval), []);
  delivered(a, first.incidentId, 1, 4 * interval);
  assert.equal(a.incident.deliveries[1].firstDeliveryState, 'delivered');
  assert.equal(a.incident.deliveries[2].firstDeliveryState, 'pending');
  assert.deepEqual(observe(a, run('u3', 'unhealthy', 6 * interval)), []);
  delivered(a, first.incidentId, 2, 6 * interval);
  assert.deepEqual(observe(a, run('u4', 'unhealthy', 6 * interval + minute)), []);
  assert.equal(observe(a, run('u5', 'unhealthy', 7 * interval))[0].kind, 'repeat');
});

test('replacement can report both outstanding business and check failure episodes', () => {
  const a = task();
  const [fault] = observe(a, run('u1', 'unhealthy', interval));
  const [failure] = observe(a, run('e1', 'error', 2 * interval));
  a.bindingGeneration++;
  assert.deepEqual(
    replacement(a, 3 * interval).map((n) => n.incidentId),
    [fault.incidentId, failure.incidentId],
  );
  assert.deepEqual(replacement(a, 3 * interval), []);
  assert.deepEqual(observe(a, run('e2', 'error', 4 * interval)), []);
  assert.equal(a.incident.count, 1);
});

test('an observation can reserve the replacement before the target resolver calls replacement', () => {
  const a = task();
  const [first] = observe(a, run('u1', 'unhealthy', interval));
  a.bindingGeneration++;
  const [notice] = observe(a, run('u2', 'unhealthy', 2 * interval));
  assert.equal(notice.kind, 'replacement');
  assert.equal(notice.incidentId, first.incidentId);
  assert.deepEqual(replacement(a, 3 * interval), []);
});

test('closed incidents retain unsent evidence and late receipts never change a new fault', () => {
  const a = task();
  const [first] = observe(a, run('u1', 'unhealthy', interval));
  assert.deepEqual(observe(a, run('h1', 'healthy', 2 * interval)), []);
  const closed = a.closedIncidents[0];
  assert.equal(closed.closedAt, 2 * interval);
  assert.equal(closed.deliveries[1].firstDeliveryState, 'pending');
  a.bindingGeneration++;
  assert.deepEqual(replacement(a, 3 * interval), []);
  const [second] = observe(a, run('u2', 'unhealthy', 4 * interval));
  delivered(a, first.incidentId, 1, 5 * interval);
  assert.equal(closed.deliveries[1].lastDeliveredAt, 5 * interval);
  assert.equal(a.incident.id, second.incidentId);
  assert.equal(a.incident.deliveries[2].firstDeliveryState, 'pending');
  delivered(a, second.incidentId, 1, 6 * interval);
  assert.equal(a.incident.deliveries[2].firstDeliveryState, 'pending');
});

test('recovery candidate preserves an unconfirmed first notice for outbox reconciliation', () => {
  const a = task();
  a.policy.recovery = true;
  const [first] = observe(a, run('u1', 'unhealthy', interval));
  const [recovery] = observe(a, run('h1', 'healthy', 2 * interval));
  assert.equal(recovery.kind, 'recovery');
  assert.equal(recovery.incidentId, first.incidentId);
  assert.equal(a.closedIncidents[0].deliveries[1].firstDeliveryState, 'pending');
});
