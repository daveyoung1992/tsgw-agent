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
const requests = [];
const http = createServer(async (req, res) => {
  if (req.url === '/health') {
    calls++;
    res.writeHead(503).end();
    return;
  }
  model++;
  let data = '';
  for await (const chunk of req) data += chunk;
  requests.push(JSON.parse(data));
  const content = JSON.stringify({
    result: 'healthy',
    checkpoint: 'cursor-' + model,
    ...(model > 1 ? { notice: { kind: 'decision', text: 'Should the change proceed?' } } : {}),
  });
  const chunk = {
    id: 'offline',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'dummy',
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
  };
  if (model === 4 || model === 5) {
    const tool = model === 4 ? 'github_list_pull_requests' : 'github_list_issues';
    chunk.choices = [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            { index: 0, id: 'fixture' + model, type: 'function', function: { name: tool, arguments: '{}' } },
          ],
        },
        finish_reason: null,
      },
    ];
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  chunk.choices = [{ index: 0, delta: {}, finish_reason: model === 4 || model === 5 ? 'tool_calls' : 'stop' }];
  res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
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
        api: 'openai-completions',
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
  // Create a fresh ordinary session outside the HTTP probe catalog.
  await session.shutdown();
  const project = join(home, 'other');
  mkdirSync(project);
  ({ session } = await startRpcSession('__new__' + randomUUID(), '', project));
  session.onEvent((e) => {
    if (e.method === 'notify') console.log(e.message);
  });
  await session.waitUntilReady();
  const { createHash } = await import('node:crypto');
  const projectId = 'agent:' + createHash('sha256').update(JSON.stringify(project)).digest('hex').slice(0, 24);
  await command(
    '/cron create ' +
      JSON.stringify({
        name: 'Agent smoke',
        projectId,
        schedule: { kind: 'interval', seconds: 600 },
        executor: { kind: 'agent', prompt: 'Only ask when necessary' },
      }),
  );
  const agent = (await owner.call('list')).tasks.find((t) => t.projectId === projectId);
  assert.equal(agent?.notificationSessionId, session.sessionId);
  for (let i = 1; i <= 3; i++) {
    await command('/cron run ' + agent.id + ' ' + agent.revision);
    for (let n = 0; n < 80 && (await owner.call('get', { id: agent.id })).running; n++) await delay(100);
    const { lastRun } = await owner.call('get', { id: agent.id });
    assert.equal(lastRun?.reason, 'agent_completed');
    if (i === 1) assert.equal((await owner.call('list')).unread.length, 1);
  }
  for (let n = 0; n < 30 && (await owner.call('list')).pending.length; n++) await delay(200);
  const final = await owner.call('list');
  assert.equal(final.unread.length, 2);
  assert.equal(final.unread[1].sessionId, session.sessionId);
  assert.equal(model, 3);
  assert.ok(JSON.stringify(requests[1].messages).includes('cursor-1'));
  assert.equal(requests[0].tools?.length ?? 0, 0);
  console.log('PASS agent, original session, checkpoint, silence and decision deduplication');
  // Force the GitHub CLI through a fixture. No host credentials, PATH or network fallback.
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "$@" >> "$HOME/requests"\necho "[]"\n', { mode: 0o700 });
  const path = process.env.PATH;
  try {
    process.env.PATH = bin;
    await command(
      '/cron create ' +
        JSON.stringify({
          name: 'GitHub smoke',
          projectId,
          schedule: { kind: 'interval', seconds: 600 },
          executor: { kind: 'agent', githubRepo: 'fixture/demo', prompt: 'Review PRs and issues' },
        }),
    );
    const github = (await owner.call('list')).tasks.find((t) => t.name === 'GitHub smoke');
    await command('/cron run ' + github.id + ' ' + github.revision);
    for (let n = 0; n < 100 && (await owner.call('get', { id: github.id })).running; n++) await delay(100);
    const { lastRun } = await owner.call('get', { id: github.id });
    assert.equal(lastRun.reason, 'agent_completed');
    const reads = readFileSync(join(home, 'requests'), 'utf8').trim().split('\n');
    assert.equal(reads.length, 2);
    assert.ok(reads[0].includes('/repos/fixture/demo/pulls?'));
    assert.ok(reads[1].includes('/repos/fixture/demo/issues?'));
    assert.equal(model, 6);
    assert.ok(!requests[3].tools.some((t) => t.function.name.includes('reply')));
    console.log('PASS SDK tool calls: PRs and issues, read-only');
  } finally {
    process.env.PATH = path;
  }
} finally {
  await session?.shutdown();
  await owner.close();
  http.close();
}
