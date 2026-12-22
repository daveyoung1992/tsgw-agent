import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCron } from '../src/core/cron/server.js';
test('a late SDK send prevents release and a lost lock fences further writes', async (t) => {
  const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'cron-')));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  let pending = 1,
    owner = true,
    ticks = 0;
  const s = startCron({
    agentDir,
    capabilities: { pendingSubmissions: () => pending, ownsLock: () => owner },
    createEngine: () => ({
      tick() {
        ticks++;
      },
      failure: assert.fail,
    }),
  });
  t.after(() => s.stop());
  const input = { updateId: 'test' };
  assert.equal((await s.call('beginDrain', input)).busy, 1);
  await assert.rejects(s.call('endDrain', input));
  pending = 0;
  await s.call('endDrain', input);
  owner = false;
  await s.tick();
  assert.equal(ticks, 0);
  await assert.rejects(s.call('beginDrain', input));
});
test('drain and restart exclude ticks and writes until the matching updater releases', async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'cron-'));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  let now = 0,
    release,
    runs = 0;
  const options = {
    agentDir,
    clock: () => now,
    createEngine: () => ({
      tick() {
        runs++;
      },
      failure: assert.fail,
      call() {
        return new Promise((resolve) => (release = resolve));
      },
    }),
  };
  const service = startCron(options);
  t.after(() => service.stop());
  const pending = service.call('pause');
  const marker = { updateId: 'current' };
  assert.equal((await service.call('beginDrain', marker)).busy, 1);
  await assert.rejects(service.call('endDrain', marker));
  release();
  await pending;
  now = 91000;
  service.tick();
  assert.equal((await service.call('drainStatus')).heartbeat, now);
  assert.equal(runs, 0);
  service.stop();
  const next = startCron(options);
  t.after(() => next.stop());
  await assert.rejects(next.call('markSeen'));
  await assert.rejects(next.call('endDrain', { updateId: 'old' }));
  await next.call('endDrain', marker);
  next.tick();
  assert.equal(runs, 1);
});
