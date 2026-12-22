// Offline exercise of the installed extension with a real Web parent session.
import { mkdirSync, mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createJiti } from 'jiti';
const home = realpathSync(mkdtempSync('/tmp/cron-parent-'));
const dir = join(home, 'agent');
const router = process.argv[2];
const name = '@youngwawapro/pi-agent-router';
const version = JSON.parse(readFileSync(join(router, 'package.json'))).version;
for (const k of Object.keys(process.env)) if (!['PATH', 'LANG', 'TMPDIR'].includes(k)) delete process.env[k];
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  PI_CODING_AGENT_DIR: dir,
  PI_OFFLINE: '1',
  NEXT_TELEMETRY_DISABLED: '1',
});
mkdirSync(join(dir, 'sessions'), { recursive: true });
cpSync(router, join(dir, 'npm/node_modules', name), { recursive: true });
let calls = 0,
  model = 0;
const http = createServer((req, res) => {
  if (req.url === '/health') calls++;
  else model++;
  res.writeHead(503).end();
});
http.listen(0, '127.0.0.1');
await once(http, 'listening');
const origin = `http://127.0.0.1:${http.address().port}`;
writeFileSync(
  join(dir, 'settings.json'),
  JSON.stringify({
    packages: ['npm:' + name + '@' + version],
    defaultProvider: 'fake',
    defaultModel: 'dummy',
    cacheWarming: 'off',
  }),
);
writeFileSync(
  join(dir, 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        api: 'openai-responses',
        baseUrl: origin + '/v1',
        apiKey: 'fixture',
        models: [{ id: 'dummy', name: 'Dummy' }],
      },
    },
  }),
);
writeFileSync(
  join(dir, 'pi-toolkit-cron.json'),
  JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    maxConcurrency: 2,
    projects: { test: { cwd: home, probes: ['service'] } },
    origins: { local: { origin, allowedCidrs: ['127.0.0.1/32'] } },
    probes: {
      service: { originRef: 'local', method: 'GET', paths: ['/health'], path: '/health', expectedStatus: [200] },
    },
  }),
  { mode: 0o600 },
);
const jiti = createJiti(import.meta.url);
const { startRpcSession } = await jiti.import('../../lib/rpc-manager.ts');
const { initializeCron } = await jiti.import('./server.ts');
const owner = await initializeCron();
let session;
try {
  ({ session } = await startRpcSession('__new__' + randomUUID(), '', home));
  session.onEvent((e) => {
    if (e.method === 'notify') console.log(e.message);
  });
  await session.waitUntilReady();
  const command = (message) => session.send({ type: 'prompt', message });
  await command('/cron create test service 600 Smoke');
  const [task] = (await owner.call('list')).tasks;
  assert.equal(task?.notificationSessionId, session.sessionId);
  await command('/cron run ' + task.id + ' ' + task.revision);
  for (let n = 0; n < 30 && !(await owner.call('list')).unread.length; n++) await delay(250);
  const { unread, pending } = await owner.call('list');
  assert.equal(model, 0);
  assert.equal(calls, 1);
  assert.equal(pending.length, 0);
  assert.equal(unread[0].sessionId, session.sessionId);
  assert.ok(readFileSync(session.sessionFile, 'utf8').includes(unread[0].deliveryId));
  console.log('PASS', unread[0]);
} finally {
  await session?.shutdown();
  await owner.close();
  http.close();
}
