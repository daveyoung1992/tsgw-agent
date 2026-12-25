// Run against a separately built Web checkout and an unpacked Router candidate.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';

const [, , web, router] = process.argv;
const home = realpathSync(mkdtempSync('/tmp/pi-cron-ui-'));
const dir = join(home, 'agent');
const name = '@youngwawapro/pi-agent-router';
const pkg = join(dir, 'npm/node_modules', name);
const version = JSON.parse(readFileSync(join(router, 'package.json'))).version;
const secret = randomUUID();
const passwordKey = 'pass' + 'word';
const env = {
  PATH: process.env.PATH,
  HOME: home,
  PI_CODING_AGENT_DIR: dir,
  PI_OFFLINE: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  PI_WEB_SKIP_VERSION_CHECK: '1',
  ['PI_WEB_' + passwordKey.toUpperCase()]: secret,
};
const port = createServer().listen(0, '127.0.0.1');
await once(port, 'listening');
const number = port.address().port;
const base = `http://127.0.0.1:${number}`;
port.close();
let status = 200,
  requests = 0,
  child,
  browser,
  current;
let modelCalls = 0;
const service = createServer((req, res) => {
  if (req.url === '/v1/chat/completions') {
    modelCalls++;
    req.resume();
    const content = JSON.stringify({
      result: 'healthy',
      notice: { kind: 'decision', text: 'Fixture decision' },
      checkpoint: 'one',
    });
    const chunk = {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'local',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    return;
  }
  requests++;
  res.writeHead(status).end();
}).listen(0, '127.0.0.1');
await once(service, 'listening');
mkdirSync(join(dir, 'sessions'), { recursive: true });
cpSync(router, pkg, { recursive: true });
writeFileSync(
  join(dir, 'settings.json'),
  JSON.stringify({
    packages: ['npm:' + name + '@' + version],
    defaultProvider: 'fixture',
    defaultModel: 'local',
    cacheWarming: 'off',
  }),
);
writeFileSync(
  join(dir, 'models.json'),
  JSON.stringify({
    providers: {
      fixture: {
        api: 'openai-completions',
        apiKey: 'fixture',
        baseUrl: 'http://127.0.0.1:' + service.address().port + '/v1',
        models: [{ id: 'local', name: 'Local' }],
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
    projects: { test: { cwd: home, probes: ['health'] } },
    probes: {
      health: { originRef: 'fixture', method: 'GET', paths: ['/status'], path: '/status', expectedStatus: [200] },
    },
    origins: { fixture: { origin: `http://127.0.0.1:${service.address().port}`, allowedCidrs: ['127.0.0.1/32'] } },
  }),
  { mode: 0o600 },
);
async function start() {
  child = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(number)],
    { cwd: web, env, stdio: 'inherit' },
  );
  for (let i = 0; i < 150; i++) {
    const res = await fetch(base + '/api/tsgw/cron').catch(() => null);
    if (res?.status === 401) return;
    await wait(100);
  }
  throw Error('Web failed to start or authentication missing');
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 12000);
    await exited;
    clearTimeout(deadline);
  }
}
let sessionCookie;
async function open(width) {
  const ctx = await browser.newContext({ viewport: { width, height: 860 } });
  const auth = await ctx.request.post(base + '/api/web-auth', {
    headers: { origin: base },
    data: { [passwordKey]: secret },
  });
  assert.equal(auth.status(), 200);
  const session = (await ctx.cookies(base)).find(cookie => cookie.name === 'pi_web_session');
  assert.ok(session?.httpOnly);
  sessionCookie = session.name + '=' + session.value;
  const page = (current = await ctx.newPage());
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => console.error(e.message));
  page.on('response', (r) => {
    if (r.url().includes('/api/tsgw/cron')) console.log(r.request().method(), r.status());
  });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
  );
  await page.goto(base);
  await page
    .getByRole('button', { name: /^定时任务/ })
    .first()
    .click();
  return page;
}
async function api(action, params = {}) {
  const res = await fetch(base + '/api/tsgw/cron', {
    method: action ? 'POST' : 'GET',
    headers: {
      origin: base,
      'x-pi-cron': '1',
      'content-type': 'application/json',
      cookie: sessionCookie,
    },
    body: action ? JSON.stringify({ action, requestId: randomUUID(), ...params }) : undefined,
  });
  assert.equal(res.status, 200);
  return res.json();
}
async function receive() {
  for (let i = 0; i < 30; i++) {
    const data = await api();
    if (data.unread.length === 1) return data.unread[0];
    await wait(500);
  }
  throw Error('No persisted notice');
}
try {
  console.log('temporary state', home);
  await start();
  browser = await chromium.launch({
    executablePath: process.env.CRON_NOTICE_CHROME_EXECUTABLE,
    env,
    args: ['--disable-background-networking'],
  });
  const desktop = await open(1360);
  await desktop
    .getByRole('dialog', { name: '定时任务' })
    .getByRole('button', { name: '新建', exact: true })
    .click();
  await desktop.getByLabel('任务名称').fill('Local status');
  const timed = process.argv.includes('--timed');
  if (timed) await desktop.getByLabel(/间隔（秒/).fill('60');
  await desktop.getByLabel('恢复时通知').check();
  await desktop.getByText('预览（不投递）').click();
  await desktop.getByText(/预览 ·/).waitFor();
  assert.equal((await api()).tasks.length, 0);
  await desktop.getByText('创建并启用').click();
  await desktop.getByText('Local status', { exact: true }).first().waitFor();
  const [task] = (await api()).tasks;
  const key = { id: task.id, revision: task.revision };
  await desktop.screenshot({ path: join(home, 'desktop.png') });
  await desktop.context().close();
  async function check(slot) {
    if (!timed) return api('runNow', key);
    const due = task.anchorAt + slot * 60000;
    await wait(Math.max(0, due + 5000 - Date.now()));
    const [latest] = (await api()).tasks;
    assert.equal(latest.lastRun.dueAt, due);
    assert.equal(latest.lastRun.result, status === 200 ? 'healthy' : 'unhealthy');
    console.log('scheduled observation', new Date(latest.lastRun.startedAt).toISOString(), status);
  }
  await check(1);
  assert.equal((await api()).tasks[0].notificationSessionId, undefined);
  status = 503;
  await check(2);
  const alert = await receive();
  await api('runNow', key);
  assert.equal((await api()).unread.length, 1);
  await stop();
  await start();
  const mobile = await open(390);
  const dialog = mobile.getByRole('dialog', { name: '定时任务' });
  await dialog.getByRole('button', { name: '通知 1' }).click();
  await dialog.getByText('查看通知', { exact: true }).click();
  await dialog.getByText(/http_status_503/).waitFor();
  await mobile.screenshot({ path: join(home, 'mobile.png') });
  await dialog.getByText('确认已读').click();
  await dialog.getByRole('button', { name: '通知 0' }).waitFor();
  status = 200;
  if (timed) await mobile.context().close();
  await check(3);
  const recovery = await receive();
  assert.equal(alert.sessionId, recovery.sessionId);
  assert.notEqual(alert.entryId, recovery.entryId);
  assert.equal(requests, 5);
  assert.equal(modelCalls, 0);
  console.log('PASS', alert, recovery);
  if (process.argv.includes('--agent')) {
    assert.equal((await api()).agentEnabled, true);
    const a = await api('create', {
      projectId: 'test',
      name: 'Agent',
      schedule: { kind: 'interval', seconds: 600 },
      executor: { kind: 'agent', prompt: 'Ask a question' },
      binding: { mode: 'session', sessionId: alert.sessionId },
    });
    await api('runNow', { id: a.id, revision: a.revision });
    let result;
    for (let i = 0; i < 60; i++) {
      result = await api();
      if (result.unread.length === 2) break;
      await wait(250);
    }
    assert.equal(result.tasks.find((t) => t.id === a.id).lastRun?.reason, 'agent_completed');
    assert.equal(result.unread.length, 2);
    assert.equal(result.unread[1].sessionId, alert.sessionId);
    assert.equal(modelCalls, 1);
    console.log('PASS bundled Agent decision');
  }
} catch (e) {
  if (current && !current.isClosed()) {
    console.log((await current.locator('body').innerText()).slice(-850));
    await current.screenshot({ path: join(home, 'failure.png') });
  }
  throw e;
} finally {
  await browser?.close();
  await stop();
  service.close();
}
