// Paths point to extracted local packages, never live installations.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const [oldWeb, candidateWeb, oldRouter, candidateRouter] = process.argv.slice(2).map((x) => realpathSync(x));
assert.ok(candidateRouter && oldWeb !== candidateWeb && oldRouter !== candidateRouter);
for (const w of [oldWeb, candidateWeb])
  for (const r of [oldRouter, candidateRouter]) {
    const home = realpathSync(mkdtempSync('/tmp/pi-matrix-')),
      dir = home + '/agent',
      pass = randomUUID(),
      name = '@youngwawapro/pi-agent-router';
    cpSync(r, dir + '/npm/node_modules/' + name, { recursive: true });
    const version = JSON.parse(readFileSync(r + '/package.json')).version;
    writeFileSync(dir + '/settings.json', JSON.stringify({ packages: ['npm:' + name + '@' + version] }));
    const listener = (await import('node:http')).createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = String(listener.address().port);
    listener.close();
    const base = 'http://127.0.0.1:' + port,
      headers = {
        origin: base,
        'content-type': 'application/json',
      };
    const web = spawn(
      process.execPath,
      ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', port],
      {
        cwd: w,
        stdio: 'inherit',
        env: {
          PATH: process.env.PATH,
          HOME: home,
          PI_CODING_AGENT_DIR: dir,
          PI_OFFLINE: '1',
          PI_WEB_SKIP_VERSION_CHECK: '1',
          NEXT_TELEMETRY_DISABLED: '1',
          ['PI_WEB_' + 'PASS' + 'WORD']: pass,
        },
      },
    );
    try {
      for (let i = 0; i < 120; i++) {
        if (web.exitCode !== null) throw Error('Server exited');
        const x = await fetch(base + '/api/tsgw/wakeups').catch(() => null);
        if (x?.status === 401) break;
        await delay(100);
      }
      const login = await fetch(base + '/api/web-auth', {
        method: 'POST', headers, body: JSON.stringify({ password: pass }),
      });
      assert.equal(login.status, 200);
      headers.cookie = login.headers.get('set-cookie').split(';')[0];
      const get = (path) => fetch(base + '/api/' + path, { headers });
      const create = await fetch(base + '/api/agent/new', {
        headers,
        method: 'POST',
        body: JSON.stringify({ cwd: home, type: 'ensure_session' }),
      });
      assert.equal(create.status, 200);
      assert.ok((await create.json()).sessionId);
      assert.equal((await get('tsgw/wakeups')).status, 200);
      const cr = await get('tsgw/cron');
      assert.equal(cr.status, w === oldWeb ? 404 : 503);
      writeFileSync(
        dir + '/pi-toolkit-cron.json',
        JSON.stringify({
          schemaVersion: 1,
          enabled: true,
          maxConcurrency: 2,
          projects: {},
          origins: {},
          probes: {},
        }),
        { mode: 0o600 },
      );
      const c = await get('tsgw/cron?action=health');
      assert.equal(c.status, w === oldWeb ? 404 : r === oldRouter ? 503 : 200);
      console.log(
        'PASS',
        w === oldWeb ? 'old-web' : 'new-web',
        r === oldRouter ? 'old-router' : 'new-router',
        create.status,
        cr.status,
        c.status,
      );
    } finally {
      if (web.exitCode === null) {
        web.kill('SIGTERM');
        let t = setTimeout(() => web.kill('SIGKILL'), 10000);
        await once(web, 'exit');
        clearTimeout(t);
      }
    }
  }
