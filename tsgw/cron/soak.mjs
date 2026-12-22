// Isolated real-time schedule smoke test. Supply an unpacked local Router candidate.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createJiti } from 'jiti';
const script = fileURLToPath(import.meta.url);
if (process.argv[2] === 'child') {
  const host = await createJiti(import.meta.url).import('./server.ts');
  const instance = await host.initializeCron();
  process.send('ready');
  process.on('message', async ({ action, input }) => {
    if (action === 'stop') {
      await instance.close();
      process.exit(0);
    }
    try {
      process.send({ data: await instance.call(action, input) });
    } catch (err) {
      console.error(err);
      process.send({ error: true });
    }
  });
  process.on('disconnect', () => process.exit(1));
} else {
  const home = realpathSync(mkdtempSync('/tmp/cron-soak-'));
  const dir = join(home, 'agent'),
    pkg = join(dir, 'npm/node_modules/@youngwawapro/pi-agent-router');
  const name = '@youngwawapro/pi-agent-router';
  const version = JSON.parse(readFileSync(join(process.argv[2], 'package.json'))).version;
  const interval = Number(process.argv[3] || 600);
  let count = 0;
  const server = createServer((req, res) => {
    count++;
    console.log('probe', count, new Date().toISOString());
    res.writeHead(count === 2 ? 503 : 200).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(pkg, { recursive: true });
  cpSync(process.argv[2], pkg, { recursive: true });
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({ packages: ['npm:' + name + '@' + version], enableSubagents: false }),
  );
  writeFileSync(
    join(dir, 'pi-toolkit-cron.json'),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      maxConcurrency: 2,
      projects: { fixture: { cwd: home, probes: ['service'] } },
      origins: { local: { origin: 'http://127.0.0.1:' + server.address().port, allowedCidrs: ['127.0.0.1/32'] } },
      probes: {
        service: { originRef: 'local', method: 'GET', paths: ['/health'], path: '/health', expectedStatus: [200] },
      },
    }),
    { mode: 0o600 },
  );
  console.log('temporary state', home);
  let p;
  async function start() {
    p = spawn(process.execPath, [script, 'child'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PI_CODING_AGENT_DIR: dir,
        PI_OFFLINE: '1',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    await Promise.race([
      once(p, 'message'),
      once(p, 'exit').then(() => {
        throw Error('host exited');
      }),
    ]);
    console.log('ready', p.pid);
  }
  async function call(action, input = {}) {
    p.send({ action, input });
    const [r] = await once(p, 'message');
    assert.ok(!r.error);
    return r.data;
  }
  async function stop() {
    p.send({ action: 'stop' });
    await once(p, 'exit');
  }
  try {
    await start();
    const t = await call('create', {
      requestId: randomUUID(),
      name: 'Soak',
      projectId: 'fixture',
      schedule: { kind: 'interval', seconds: interval },
      executor: { kind: 'probe', ref: 'service' },
      policy: { recovery: true },
    });
    console.log('first due', new Date(t.nextDueAt).toISOString());
    for (let i = 1; i <= 3; i++) {
      await wait(Math.max(0, t.anchorAt + i * interval * 1000 - Date.now() + 6000));
      let state = await call('list');
      for (let attempt = 0; attempt < 20 && state.pending.length; attempt++) {
        await wait(1000);
        state = await call('list');
      }
      console.log(i, JSON.stringify(state));
      assert.equal(count, i);
      assert.equal(state.tasks[0].lastRun.result, i === 2 ? 'unhealthy' : 'healthy');
      assert.equal(state.unread.length, i - 1);
      if (i === 1) assert.equal(state.tasks[0].notificationSessionId, undefined);
      if (i === 2) {
        await stop();
        await start();
      }
      if (i === 3) assert.equal(state.unread[0].sessionId, state.unread[1].sessionId);
    }
    console.log('PASS');
  } finally {
    if (p?.connected) await stop();
    server.close();
  }
}
