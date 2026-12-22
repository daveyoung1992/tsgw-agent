import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
import { createEventBus } from '@earendil-works/pi-coding-agent';

test('ordinary bus, owner and socket share one instance. No takeover on lost connection', async (t) => {
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cron-'));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old) process.env.PI_CODING_AGENT_DIR = old;
    else delete process.env.PI_CODING_AGENT_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url);
  const { initializeCron, forward, cronCall } = await jiti.import('./server.ts');
  const { attachCron } = await jiti.import('./bridge.ts');
  const name = '@youngwawapro/pi-agent-router';
  const pkg = join(dir, 'npm/node_modules', name);
  mkdirSync(join(pkg, 'src/core/cron'), { recursive: true });
  writeFileSync(join(dir, 'pi-toolkit-cron.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ packages: ['npm:' + name + '@1'] }));
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name, version: '1', type: 'module', files: ['src/core/cron/server.js'] }),
  );
  writeFileSync(
    join(pkg, 'src/core/cron/server.js'),
    'export const protocol=1;export function startCron(){let n=0;return {call(a,i,s){return {n:++n,a,s,busy:0}},stop(){}}}',
  );
  const host = await initializeCron();
  t.after(() => host.close());
  assert.equal(await initializeCron(), host);
  const bus = createEventBus();
  let c;
  attachCron(bus, () => ({ sessionId: 'parent', cwd: dir }), cronCall);
  bus.emit('pi-web.cron-control.v1', { sessionId: 'parent', accept: (fn) => (c = fn) });
  assert.equal((await c('pause', {})).s.sessionId, 'parent');
  assert.equal((await forward(dir, 'markSeen')).n, 2);
  assert.equal((await cronCall('drainStatus')).n, 3);
  await host.close();
  await assert.rejects(forward(dir, 'pause'));
});
