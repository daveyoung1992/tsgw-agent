import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { startCron, createEngine } from '../src/core/cron/server.js';

async function fixture(t, extra = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cron-test-')));
  let status = 200,
    count = 0,
    now = Date.now(),
    state = 'delivered',
    gone = false;
  const http = createServer((req, res) => {
    count++;
    res.writeHead(status).end();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const cfg = {
    schemaVersion: 1,
    enabled: true,
    maxConcurrency: 2,
    projects: { x: { cwd: dir, probes: ['probe'] } },
    origins: { svc: { origin: `http://127.0.0.1:${http.address().port}`, allowedCidrs: ['127.0.0.1/32'] } },
    probes: {
      probe: { originRef: 'svc', method: 'GET', paths: ['/status'], path: '/status', expectedStatus: [200] },
    },
  };
  const path = join(dir, 'pi-toolkit-cron.json');
  const configure = () => writeFileSync(path, JSON.stringify(cfg), { mode: 0o600 });
  configure();
  const sent = [];
  const adapter = {
    validate(id, cwd) {
      assert.equal(cwd, dir);
      assert.equal(id, 'origin');
      return {};
    },
    missing() {
      return gone;
    },
    async dispatch(task, d, save) {
      if (d.state === 'unknown') return { state: 'unknown' };
      if (gone) {
        task.notificationSessionId = 'new';
        task.bindingGeneration++;
        gone = false;
      }
      d.generation = task.bindingGeneration;
      d.targetId = task.notificationSessionId;
      d.state = 'sending';
      save();
      sent.push({ ...d });
      return { state, entryId: d.deliveryId };
    },
  };
  const notices = {
    createNoticeSnapshot: () => ({ schemaVersion: 1, notices: [], seen: [] }),
    listNotices: (n) => n.notices,
    updateNoticeSnapshot: (n, r) => ({ ...n, notices: [...n.notices, r] }),
  };

  const start = () =>
    startCron({ agentDir: dir, clock: () => now, createEngine, capabilities: { adapter, notices, ...extra } });
  let server = start();
  t.after(() => {
    server.stop();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const source = { sessionId: 'origin', cwd: dir };
  const request = (op, input = {}, ctx = source) => server.call(op, { requestId: randomUUID(), ...input }, ctx);
  const draft = {
    name: 'sample',
    projectId: 'x',
    schedule: { kind: 'interval', seconds: 600 },
    executor: { kind: 'probe', ref: 'probe' },
  };
  const step = async (advance = 0) => {
    now += advance;
    await server.tick();
  };
  const file = join(dir, 'integrations/cron/state.json');
  return {
    draft,
    step,
    request,
    sent,
    source,
    cfg,
    configure,
    file,
    path,
    read: () => JSON.parse(readFileSync(file)),
    reset() {
      server.stop();
      server = start();
    },
    status(n) {
      status = n;
    },
    count: () => count,
    state(x) {
      state = x;
    },
    gone() {
      gone = true;
    },
  };
}

const agentDraft = (projectId) => ({
  name: 'triage',
  projectId,
  schedule: { kind: 'interval', seconds: 600 },
  executor: { kind: 'agent', prompt: 'Review new comments', githubRepo: 'example/demo', allowReplies: true },
});

test('an ordinary unregistered project can schedule an agent, reuse a checkpoint and ask once in its source', async (t) => {
  const calls = [];
  const f = await fixture(t, {
    runAgent: async (input) => {
      calls.push(input);
      if (calls.length === 1) input.reserve('gh:123');
      return {
        result: 'healthy',
        reason: 'ok',
        checkpoint: 'cursor-' + calls.length,
        notice: calls.length > 1 ? 'Decision required' : undefined,
        usage: { tokens: 14 },
      };
    },
  });
  f.cfg.projects = {};
  f.configure();
  await f.step();
  const list = await f.request('list');
  assert.equal(list.agentEnabled, true);
  assert.equal(list.projects.length, 1);
  const draft = agentDraft(list.projects[0].id);
  await assert.rejects(f.request('preview', draft));
  await assert.rejects(f.request('create', { ...draft, schedule: { kind: 'interval', seconds: 60 } }));
  await assert.rejects(f.request('create', { ...draft, executor: { ...draft.executor, command: 'not-allowed' } }));
  await assert.rejects(f.request('create', { ...draft, projectId: 'unknown' }));
  const task = await f.request('create', draft);
  assert.equal(task.notificationSessionId, 'origin');
  await f.step(600000);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.read().tasks[0].actions, ['gh:123']);
  f.reset();
  await f.step(600000);
  await f.step();
  await f.step(600000);
  await f.step();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].actions, ['gh:123']);
  assert.equal(calls[2].checkpoint, 'cursor-2');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].content, /Decision required/);
  assert.equal(f.sent[0].targetId, 'origin');
  const latest = await f.request('get', { id: task.id });
  assert.equal(latest.checkpoint, undefined);
  assert.equal(latest.actions, undefined);
  assert.equal(latest.lastRun.usage.tokens, 14);
  assert.equal(f.count(), 0);
});

test('reserve before external write survives uncertain outcome and cannot be reused', async (t) => {
  let writes = 0;
  const f = await fixture(t, {
    runAgent: async (input) => {
      input.reserve('comment:7');
      writes++;
      throw Error('lost response');
    },
  });
  await f.request('create', agentDraft('x'));
  await f.step(600000);
  f.reset();
  await f.step(600000);
  await f.step();
  assert.equal(writes, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.read().tasks[0].lastRun.result, 'error');
});

test('manual agent returns immediately but counts towards drain until abort settles', async (t) => {
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
    runAgent: async (input, signal) => {
      await waiting;
      signal.throwIfAborted();
      return { result: 'healthy', reason: 'ok' };
    },
  });
  const { id, revision } = await f.request('create', agentDraft('x'));
  const ack = await f.request('runNow', { id, revision });
  assert.ok(ack.runId);
  assert.equal((await f.request('drainStatus')).busy, 1);
  await assert.rejects(f.request('runNow', { id, revision }));
  await f.request('pause', { id, revision });
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await f.request('drainStatus')).busy, 0);
  assert.equal(f.read().tasks[0].enabled, false);
});

test('corrupt snapshots fail closed, a failed claim cannot start a probe or send', async (t) => {
  const f = await fixture(t);
  await f.request('create', f.draft);
  const data = readFileSync(f.file);
  writeFileSync(f.file, '{');
  assert.throws(() => f.reset());
  assert.equal(readFileSync(f.file, 'utf8'), '{');
  writeFileSync(f.file, data);
  f.reset();
  rmSync(f.file);
  mkdirSync(f.file);
  await f.step(600000);
  assert.equal((await f.request('health')).error, 'storage');
  assert.equal(f.count(), 0);
  assert.equal(f.sent.length, 0);
  await assert.rejects(f.request('create', f.draft), { status: 503 });
});

test('a full unread projection leaves the outbox intact until space is available', async (t) => {
  const f = await fixture(t);
  await f.request('create', f.draft);
  f.status(503);
  const db = f.read();
  db.notices.notices = Array.from({ length: 4096 }, (_, i) => ({ noticeSeq: i + 1 }));
  writeFileSync(f.file, JSON.stringify(db));
  f.reset();
  await f.step(600000);
  await f.step();
  assert.equal((await f.request('health')).error, 'capacity');
  assert.equal(f.sent.length, 0);
  const saved = f.read();
  assert.equal(saved.pending.length, 1);
  saved.notices.notices = [];
  writeFileSync(f.file, JSON.stringify(saved));
  f.reset();
  await f.step();
  assert.equal(f.sent.length, 1);
  assert.equal(f.read().pending.length, 0);
});

test('a transient catalog failure pauses checks without revoking unchanged or resuming paused tasks', async (t) => {
  const f = await fixture(t);
  await f.request('create', f.draft);
  const other = await f.request('create', { ...f.draft, name: 'paused' });
  await f.request('pause', { id: other.id, revision: 1 });
  writeFileSync(f.path, '{');
  await f.step(600000);
  assert.equal(f.count(), 0);
  assert.equal((await f.request('list')).health.error, 'configuration');
  f.configure();
  await f.step();
  assert.equal(f.count(), 1);
  assert.deepEqual(
    f.read().tasks.map((t) => t.enabled),
    [true, false],
  );
});

test('an overflow summary acknowledges the current incident and allows the next reminder', async (t) => {
  const f = await fixture(t);
  const task = await f.request('create', { ...f.draft, policy: { repeatAfterSeconds: 60 } });
  const db = f.read();
  db.pending = Array.from({ length: 100 }, (_, i) => ({
    taskId: task.id,
    deliveryId: 'old' + i,
    state: 'pending',
    incidentId: 'old' + i,
    attempts: 0,
    createdAt: 123,
    content: 'previous',
  }));
  writeFileSync(f.file, JSON.stringify(db));
  f.reset();
  f.status(503);
  f.state('unsent');
  await f.step(600000);
  const combined = f.read();
  assert.equal(combined.pending.length, 100);
  const incident = combined.tasks[0].incident;
  assert.ok(combined.pending.at(-1).related.includes(incident.id));
  combined.pending = combined.pending.slice(-1);
  writeFileSync(f.file, JSON.stringify(combined));
  f.reset();
  await f.request('rebind', { id: task.id, revision: task.revision, binding: { mode: 'source' } });
  assert.equal(f.read().pending.length, 1);
  assert.equal(f.read().tasks[0].incident.deliveries[2].firstDeliveryId, combined.pending[0].deliveryId);
  f.state('delivered');
  await f.step();
  assert.equal(f.read().tasks[0].incident.deliveries[2].firstDeliveryState, 'delivered');
  await f.step(600000);
  assert.equal(f.read().pending[0].kind, 'repeat');
});

test('source binding, silence, state transitions, restart and idempotent writes', async (t) => {
  const f = await fixture(t);
  const draft = { ...f.draft, requestId: 'create-1', policy: { recovery: true } };
  const task = await f.request('create', draft);
  assert.equal((await f.request('create', draft)).id, task.id);
  await assert.rejects(f.request('create', { ...draft, name: 'different' }), { status: 409 });
  assert.equal(task.notificationSessionId, 'origin');
  for (const status of [200, 503, 503, 200, 503]) {
    f.status(status);
    await f.step(600000);
    await f.step();
    f.reset();
  }
  assert.equal(f.count(), 5);
  assert.deepEqual(
    f.sent.map((d) => d.kind),
    ['unhealthy', 'recovery', 'unhealthy'],
  );
  const id = task.id;
  assert.equal((await f.request('history', { id })).runs.length, 5);
  assert.equal((await f.request('list', {}, { cwd: '/other' })).tasks.length, 0);
  const paused = await f.request('pause', { id, revision: 1 });
  await f.step(600000);
  assert.equal(f.count(), 5);
  await assert.rejects(f.request('resume', { id, revision: 1 }), { status: 409 });
  const resumed = await f.request('resume', { id, revision: paused.revision });
  await f.request('remove', { id, revision: resumed.revision });
  assert.equal((await f.request('list')).tasks.length, 0);
});

test('unknown receipt on a deleted target permits a replacement but no blind replay', async (t) => {
  const f = await fixture(t);
  await f.request('create', f.draft);
  f.state('unknown');
  f.status(503);
  await f.step(600000);
  await f.step();
  f.gone();
  f.state('delivered');
  await f.step(901000);
  await f.step();
  assert.equal(f.read().pending.length, 1);
  assert.equal(f.read().pending[0].state, 'unknown');
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[0].deliveryId, f.sent[1].deliveryId);
});

test('preview does not change status, revocation pauses, crash leaves a visible gap', async (t) => {
  const f = await fixture(t);
  const { id } = await f.request('create', f.draft);
  await f.request('preview', { id });
  assert.equal(f.read().runs.length, 0);
  const db = f.read();
  db.tasks[0].running = { runId: 'lost', taskId: id, dueAt: 1 };
  writeFileSync(f.file, JSON.stringify(db));
  f.reset();
  assert.equal(f.read().gaps.length, 1);
  assert.equal(f.read().runs[0].result, 'unknown');
  f.cfg.projects.x.probes = [];
  f.configure();
  await f.step(600000);
  assert.equal(f.read().tasks[0].revoked, true);
  assert.equal(f.count(), 1);
  assert.equal(f.sent.length, 0);
});
