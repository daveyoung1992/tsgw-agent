// Run from an isolated production build. No real accounts or external endpoints.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as https } from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { startPiAccess } from '../login2/login2-start.mjs';

const home = realpathSync(mkdtempSync('/tmp/pi-web-login-'));
const cert = join(home, 'cert.pem');
const key = join(home, 'key.pem');
const cwd = join(home, 'workspace');
mkdirSync(cwd);
const sessions = join(home, 'agent', 'sessions', 'test');
mkdirSync(sessions, { recursive: true });
const sessionId = randomUUID();
writeFileSync(join(sessions, sessionId + '.jsonl'), JSON.stringify({
  type: 'session', version: 3, id: sessionId, cwd, timestamp: new Date().toISOString(),
}) + '\n');
const socketPath = join(home, 'health.sock');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const clientId = 'web-fixture';
const clientSecret = randomUUID();
const password = randomUUID();
const codes = new Map();
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const servers = [];
let browser, child, origin, issuer, subject = 'operator', tokenRequests = 0;
async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function provider(req, res) {
  const { pathname, searchParams: params } = new URL(req.url, issuer);
  res.setHeader('Content-Type', 'application/json');
  if (pathname === '/issuer/.well-known/openid-configuration') {
    res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token',
      jwks_uri: issuer + 'keys', response_types_supported: ['code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
      code_challenge_methods_supported: ['S256'] }));
  } else if (pathname === '/issuer/keys') {
    res.end(JSON.stringify({ keys: [jwk] }));
  } else if (pathname === '/issuer/authorize') {
    assert.equal(params.get('client_id'), clientId);
    assert.equal(params.get('redirect_uri'), origin + '/api/web-auth/oidc/callback');
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('response_type'), 'code');
    assert.ok(params.get('nonce') && params.get('state'));
    const code = randomUUID();
    codes.set(code, params);
    const target = new URL(params.get('redirect_uri'));
    target.search = new URLSearchParams({ code, state: params.get('state') });
    res.writeHead(302, { Location: target.href }).end();
  } else if (pathname === '/issuer/token') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const form = new URLSearchParams(data);
    const input = codes.get(form.get('code'));
    assert.ok(input && codes.delete(form.get('code')));
    assert.equal(form.get('client_id'), clientId);
    assert.ok(form.get('client_secret') === clientSecret);
    assert.equal(form.get('redirect_uri'), input.get('redirect_uri'));
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), input.get('code_challenge'));
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: issuer, aud: clientId, sub: subject, iat: now, exp: now + 60, nonce: input.get('nonce') };
    const jwt = encode({ kid: jwk.kid, alg: jwk.alg }) + '.' + encode(payload);
    const signature = sign('sha256', Buffer.from(jwt), privateKey).toString('base64url');
    tokenRequests++;
    res.end(JSON.stringify({ id_token: jwt + '.' + signature, token_type: 'Bearer', access_token: randomUUID(), expires_in: 60 }));
  } else res.writeHead(404).end();
}
function health(path) {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, timeout: 15000 }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => res.statusCode === 200 ? resolve(JSON.parse(data)) : reject(Error(`${path} ${res.statusCode}`)));
    }).on('timeout', function () { this.destroy(Error('Health timeout')); }).on('error', reject).end();
  });
}
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  // Separate listeners make accidental browser or backchannel port changes fail.
  // Different sites ensure Chromium actually sends a cross-site callback.
  const publicPort = await listen(https(tls, (req, res) => {
    if (new URL(req.url, issuer).pathname !== '/issuer/authorize') return res.writeHead(404).end();
    return provider(req, res);
  }));
  issuer = `https://localhost:${publicPort}/issuer/`;
  const backchannelPort = await listen(https(tls, (req, res) => {
    if (new URL(req.url, issuer).pathname === '/issuer/authorize') return res.writeHead(404).end();
    return provider(req, res);
  }));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const gateway = https(tls, (req, res) => {
    const forward = request({ host: '127.0.0.1', port, method: req.method, path: req.url,
      headers: { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': req.headers.host } }, upstream => {
      res.writeHead(upstream.statusCode, upstream.headers);
      upstream.pipe(res);
    });
    forward.on('error', () => res.writeHead(502).end());
    req.pipe(forward);
  });
  origin = `https://127.0.0.1:${await listen(gateway)}`;
  child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], {
    stdio: 'inherit', env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: '1', NODE_EXTRA_CA_CERTS: cert,
      PI_CODING_AGENT_DIR: join(home, 'agent'), NEXT_TELEMETRY_DISABLED: '1', PI_WEB_SKIP_VERSION_CHECK: '1',
      PI_WEB_AUTH_MODE: 'oidc', PI_WEB_SESSION_SECRET: randomUUID(), PI_WEB_PUBLIC_URL: origin,
      PI_WEB_OIDC_ISSUER: issuer, PI_WEB_OIDC_BACKCHANNEL_PORT: String(backchannelPort),
      PI_WEB_OIDC_CLIENT_ID: clientId, PI_WEB_OIDC_CLIENT_SECRET: clientSecret,
      PI_WEB_OIDC_ALLOWED_SUBJECTS: subject, PI_WEB_HEALTH_SOCKET: socketPath, PI_WEB_HEALTH_CWD: cwd },
  });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: 'reduce' });
  const api = context.request;
  const status = async () => (await api.get(origin + '/api/web-auth')).json();
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 100) throw Error('Server failed to initialize');
    if ((await api.get(origin + '/api/web-auth')).ok()) break;
    await delay(150);
  }
  assert.partialDeepStrictEqual(await status(), { enabled: true, authenticated: false, passwordEnabled: false, oidcEnabled: true });
  assert.ok([403, 404, 405].includes((await api.post(origin + '/api/web-auth', { data: { password } })).status()));
  const denied = await api.get(origin + '/api/agent/running', { headers: { Authorization: 'Basic ' + Buffer.from('pi:' + password).toString('base64') } });
  assert.equal(denied.status(), 401);
  assert.equal(denied.headers()['www-authenticate'], undefined);
  const cron = origin + '/api/tsgw/cron';
  assert.equal((await api.get(cron)).status(), 401);
  const invalidAction = { data: { action: 'invalid' }, headers: { origin, 'x-pi-cron': '1' } };
  assert.equal((await api.post(cron, invalidAction)).status(), 401);
  const page = await context.newPage();
  const destination = origin + '/?auth-check=1';
  await page.goto(destination);
  await startPiAccess(page);
  await page.locator('[data-pi-oidc]').waitFor();
  assert.equal(await page.locator('input[type=password]').count(), 0);
  await page.locator('[data-pi-oidc]').click();
  await page.waitForURL(destination, { timeout: 15000 });
  assert.equal((await status()).authenticated, true);
  assert.ok((await context.cookies(origin)).some(c => c.name === 'pi_web_session' && c.httpOnly && c.secure));
  assert.equal((await api.get(origin + '/api/agent/running')).status(), 200);
  console.log('PASS signed cross-site OIDC with separate HTTPS backchannel port, PKCE, cookie and return path');
  // An unknown action should reach validation, even without a local password.
  assert.equal((await api.get(origin + '/api/tsgw/cron?action=invalid')).status(), 400);
  assert.equal((await api.post(cron, { data: invalidAction.data })).status(), 403);
  assert.equal((await api.post(cron, invalidAction)).status(), 400);
  const terminal = await api.post(origin + '/api/terminal', { data: { cwd } });
  assert.equal(terminal.status(), 200);
  const { id } = await terminal.json();
  try {
    const busy = await health('/health/idle');
    assert.equal(busy.idle, false);
    assert.equal(busy.activeTerminals, 1);
  } finally {
    assert.equal((await api.delete(origin + '/api/terminal/' + id)).status(), 200);
  }
  assert.equal((await health('/health/idle')).idle, true);
  console.log('PASS live terminal prevents upgrade until closed');
  await context.clearCookies();
  await page.waitForURL(url => url.pathname === '/login2', { timeout: 12000 });
  assert.equal(new URL(page.url()).searchParams.get('next'), '/?auth-check=1');
  console.log('PASS expired cookie redirects the active tab');
  subject = 'not-authorized';
  await page.goto(origin + '/api/web-auth/oidc');
  await page.waitForURL(url => url.pathname === '/login2' && url.searchParams.get('error') === 'oidc');
  assert.equal(tokenRequests, 2);
  assert.equal((await status()).authenticated, false);
  console.log('PASS unauthorized subject denied');
  assert.equal((await health('/health/live')).live, true);
  assert.equal((await health('/health/ready')).ready, true);
  assert.equal((await health('/health/idle')).idle, true);
  assert.ok((await health('/health/version')).currentVersion);
  const query = '?cwd=' + encodeURIComponent(cwd);
  assert.ok(Array.isArray((await health('/health/components' + query)).packages));
  assert.ok((await health('/health/capabilities' + query)).profiles);
  console.log('PASS live production-build Unix socket checks');
} finally {
  await browser?.close();
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  if (child && child.exitCode === null && !child.signalCode) {
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
    child.kill('SIGTERM');
    await once(child, 'exit');
    clearTimeout(timer);
  }
  rmSync(home, { recursive: true, force: true });
}
