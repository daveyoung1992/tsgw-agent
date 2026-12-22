import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveProbe, runProbe } from '../src/core/cron/probe.js';

const probeModule = fileURLToPath(new URL('../src/core/cron/probe.js', import.meta.url));
const executor = { kind: 'probe', ref: 'service-health' };
const origin = (host = 'service.example.invalid', protocol = 'https:') => protocol + '//' + host;
const ipv4 = { address: '192.0.2.17', family: 4 };
const ipv6 = { address: '2001:db8:1::17', family: 6 };

// Test-only generator. All paths are temporary, all addresses are documentation
// ranges, and every HTTP/DNS operation is replaced in the execution tests.
function temporaryConfig(t) {
  const agentDir = mkdtempSync(join(realpathSync(tmpdir()), 'cron-probe-'));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const cwd = join(agentDir, 'project');
  mkdirSync(cwd);
  const file = join(agentDir, 'pi-toolkit-cron.json');
  const config = {
    schemaVersion: 1,
    enabled: true,
    maxConcurrency: 4,
    projects: { ops: { cwd, probes: ['service-health'] }, viewer: { cwd, probes: [] } },
    origins: { api: { origin: origin(), allowedCidrs: ['192.0.2.0/24', '2001:db8:1::/48'] } },
    probes: {
      'service-health': {
        originRef: 'api',
        method: 'GET',
        paths: ['/health', '/ready?full=1'],
        path: '/health',
        expectedStatus: [200, 204],
      },
    },
  };
  function write(value = config) {
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  write();
  return { agentDir, file, config, write };
}

function resolvedProbe(t, change = () => {}) {
  const { config } = temporaryConfig(t);
  change(config, config.probes['service-health'], config.origins.api);
  return resolveProbe(config, 'ops', executor);
}

function mockNetwork(t, { answers = [ipv4], lookup, respond } = {}) {
  const calls = { dns: [], http: [], https: [], requests: [] };
  t.mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected real socket connection'));
  t.mock.method(dns, 'lookup', (host, options, callback) => {
    calls.dns.push({ host, options });
    if (lookup) lookup(callback);
    else queueMicrotask(() => callback(null, answers));
  });
  for (const [transport, name] of [
    [http, 'http'],
    [https, 'https'],
  ]) {
    t.mock.method(transport, 'request', (options, callback) => {
      calls[name].push(options);
      const request = new EventEmitter();
      request.destroyed = false;
      request.destroy = () => {
        request.destroyed = true;
      };
      request.end = () => {
        if (respond) respond(request, callback);
        else sendResponse(callback);
      };
      calls.requests.push(request);
      return request;
    });
  }
  return calls;
}

function sendResponse(callback, { status = 200, headers = {}, chunks = [], complete = true, hold = false } = {}) {
  const response = new PassThrough();
  Object.assign(response, { statusCode: status, headers, complete: false });
  callback(response);
  for (const chunk of chunks) {
    if (response.destroyed) break;
    response.write(chunk);
  }
  if (!hold && !response.destroyed) {
    response.complete = complete;
    response.end();
  }
  return response;
}

const expected = (result, reason) => ({ result, reason });

test('loadConfig returns the original structure, and absent config disables Cron', (t) => {
  const { config, agentDir, file } = temporaryConfig(t);
  assert.deepEqual(loadConfig(agentDir), config);
  rmSync(file);
  assert.equal(loadConfig(agentDir), null);
  assert.throws(() => resolveProbe(null, 'ops', executor), /disabled/);
});

test('config file must be a private regular file with valid bounded UTF-8 JSON', (t) => {
  const { file, agentDir, write, config } = temporaryConfig(t);
  chmodSync(file, 0o644);
  assert.throws(() => loadConfig(agentDir), /owner or mode/);
  chmodSync(file, 0o400);
  assert.throws(() => loadConfig(agentDir), /owner or mode/);
  chmodSync(file, 0o600);
  writeFileSync(file, Buffer.from([0xff]));
  assert.throws(() => loadConfig(agentDir), /UTF-8/);
  writeFileSync(file, '{');
  assert.throws(() => loadConfig(agentDir), /JSON/);
  writeFileSync(file, Buffer.alloc(256 * 1024 + 1));
  assert.throws(() => loadConfig(agentDir), /file size/);
  writeFileSync(file, JSON.stringify(config).replace('"enabled":true', '"enabled":false,"enabl\\u0065d":true'));
  assert.throws(() => loadConfig(agentDir), /duplicate JSON key/);
  write();
  const alternate = join(agentDir, 'alternate.json');
  writeFileSync(alternate, JSON.stringify(config), { mode: 0o600 });
  rmSync(file);
  symlinkSync(alternate, file);
  assert.throws(() => loadConfig(agentDir), /file open/);
  rmSync(file);
  mkdirSync(file, { mode: 0o600 });
  assert.throws(() => loadConfig(agentDir), /owner or mode/);
});

test('strict schema rejects invalid types, unknown fields, references, paths and CIDRs', (t) => {
  const { config, write, agentDir } = temporaryConfig(t);
  const cases = [
    (c) => {
      c.schemaVersion = 2;
    },
    (c) => {
      c.enabled = 'true';
    },
    (c) => {
      c.maxConcurrency = 0;
    },
    (c) => {
      c.maxConcurrency = 33;
    },
    (c) => {
      delete c.maxConcurrency;
    },
    (c) => {
      c.extra = true;
    },
    (c) => {
      c.projects = [];
    },
    (c) => {
      c.projects.ops.extra = 1;
    },
    (c) => {
      c.projects.ops.cwd += '/..';
    },
    (c) => {
      c.projects.ops.cwd += '/missing';
    },
    (c) => {
      c.projects.ops.cwd = 'relative';
    },
    (c) => {
      c.projects.ops.probes = ['unknown'];
    },
    (c) => {
      c.projects.ops.probes.push('service-health');
    },
    (c) => {
      c.origins.api.headers = {};
    },
    (c) => {
      c.origins.api.origin = origin('user@service.example.invalid');
    },
    (c) => {
      c.origins.api.origin = origin('service.example.invalid/path');
    },
    (c) => {
      c.origins.api.origin = origin('service.example.invalid?');
    },
    (c) => {
      c.origins.api.origin = origin('service.example.invalid#');
    },
    (c) => {
      c.origins.api.origin = origin('service.example.invalid:0');
    },
    (c) => {
      c.origins.api.origin = origin('service.example.invalid', 'ftp:');
    },
    (c) => {
      c.origins.api.origin = origin('0xc0000211', 'http:');
    },
    (c) => {
      c.origins.api.origin = origin('192.0.3.1', 'http:');
    },
    (c) => {
      c.origins.api.allowedCidrs = [];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['192.0.2.17/24'];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['192.0.2.0/33'];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['0.0.0.0/0'];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['2001:db8::1/64'];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['::ffff:192.0.2.17/128'];
    },
    (c) => {
      c.origins.api.allowedCidrs = ['fe80::%en0/64'];
    },
    (c) => {
      c.probes['service-health'].originRef = 'missing';
    },
    (c) => {
      c.probes['service-health'].method = 'POST';
    },
    (c) => {
      c.probes['service-health'].paths = ['/health', '/health'];
    },
    (c) => {
      c.probes['service-health'].path = '/missing';
    },
    (c) => {
      c.probes['service-health'].expectedStatus = ['200'];
    },
    (c) => {
      c.probes['service-health'].expectedStatus = [302];
    },
    (c) => {
      c.probes['service-health'].expectedStatus = [200, 200];
    },
    (c) => {
      c.probes['service-health'].timeoutSeconds = 61;
    },
    (c) => {
      c.probes['service-health'].expectedJson = { field: 'status', equals: {} };
    },
    (c) => {
      c.probes['service-health'].extra = true;
    },
    (c) => {
      Object.defineProperty(c.probes, '__proto__', { value: {}, enumerable: true });
    },
  ];
  for (const path of [
    origin(),
    '//other/health',
    '/a/../health',
    '/./health',
    '/%2e%2e/health',
    '/a%2fb',
    '/a\\b',
    '/a#x',
    '/a?x=%2f',
    '/a?x=1?y=2',
    '/a\n',
  ]) {
    cases.push((c) => {
      c.probes['service-health'].paths.push(path);
    });
  }
  for (const [index, change] of cases.entries()) {
    const copy = structuredClone(config);
    change(copy);
    write(copy);
    assert.throws(() => loadConfig(agentDir), /Invalid cron configuration/, `invalid case ${index}`);
  }
  const real = config.projects.ops.cwd;
  const alias = join(agentDir, 'alias');
  symlinkSync(real, alias);
  config.projects.ops.cwd = alias;
  write();
  assert.throws(() => loadConfig(agentDir), /projects.cwd/);
});

test('resolveProbe enforces exact project, executor, path and timeout grants', (t) => {
  const { config } = temporaryConfig(t);
  const base = resolveProbe(config, 'ops', executor);
  assert.equal(base.path, '/health');
  assert.equal(base.timeoutSeconds, 20);
  assert.match(base.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(JSON.stringify(base)), base);
  const custom = resolveProbe(config, 'ops', { ...executor, path: '/ready?full=1', timeoutSeconds: 1 });
  assert.equal(custom.path, '/ready?full=1');
  assert.equal(custom.timeoutSeconds, 1);
  assert.notEqual(custom.digest, base.digest);
  for (const change of [
    { kind: 'script' },
    { ref: 'constructor' },
    { ref: 'missing' },
    { originRef: 'api' },
    { method: 'HEAD' },
    { url: origin() },
    { path: '/ready' },
    { path: '/ready?full=2' },
    { path: origin() },
    { path: undefined },
    { timeoutSeconds: 0 },
    { timeoutSeconds: 1.5 },
    { timeoutSeconds: 21 },
    { timeoutSeconds: undefined },
  ])
    assert.throws(() => resolveProbe(config, 'ops', { ...executor, ...change }));
  for (const project of ['missing', 'viewer', '__proto__'])
    assert.throws(() => resolveProbe(config, project, executor));
  config.enabled = false;
  assert.throws(() => resolveProbe(config, 'ops', executor), /disabled/);
});

test('digest is stable across ordering and changes with the effective authorization; snapshots are detached', (t) => {
  const { config } = temporaryConfig(t);
  const base = resolveProbe(config, 'ops', executor);
  const probe = config.probes['service-health'];
  probe.paths.reverse();
  probe.expectedStatus.reverse();
  config.origins.api.allowedCidrs.reverse();
  assert.equal(resolveProbe(config, 'ops', executor).digest, base.digest);
  config.maxConcurrency = 3;
  config.projects.viewer.probes.push('service-health');
  assert.equal(resolveProbe(config, 'ops', executor).digest, base.digest);
  for (const change of [
    (c) => {
      c.origins.api.origin = origin('other.example.invalid');
    },
    (c) => {
      c.origins.api.allowedCidrs = ['192.0.2.17/32'];
    },
    (c) => {
      c.probes['service-health'].method = 'HEAD';
    },
    (c) => {
      c.probes['service-health'].paths.push('/extra');
    },
    (c) => {
      c.probes['service-health'].path = '/ready?full=1';
    },
    (c) => {
      c.probes['service-health'].expectedStatus = [200];
    },
    (c) => {
      c.probes['service-health'].timeoutSeconds = 30;
    },
    (c) => {
      c.probes['service-health'].expectedJson = { field: 'status', equals: 'ok' };
    },
  ]) {
    const copy = structuredClone(config);
    change(copy);
    assert.notEqual(resolveProbe(copy, 'ops', executor).digest, base.digest);
  }
  config.origins.api.allowedCidrs.length = 0;
  assert.deepEqual(base.allowedCidrs, ['192.0.2.0/24', '2001:db8:1::/48']);
  config.origins.api.allowedCidrs.push('192.0.2.0/24');
  config.projects.ops.probes = [];
  assert.throws(() => resolveProbe(config, 'ops', executor), /executor.ref/);
});

test('CLI accepts a staged absolute file, emits no configuration and fails safely', (t) => {
  const { agentDir, file, config } = temporaryConfig(t);
  const staged = join(agentDir, 'staged.json');
  writeFileSync(staged, JSON.stringify(config), { mode: 0o600 });
  const invoke = (...args) => spawnSync(process.execPath, [probeModule, ...args], { encoding: 'utf8' });
  for (const path of [file, staged]) {
    const result = invoke(path);
    assert.equal(result.status, 0);
    assert.equal(result.stdout + result.stderr, '');
  }
  chmodSync(staged, 0o644);
  for (const args of [[], ['relative.json'], [staged], [file, 'extra'], [join(agentDir, 'missing')]]) {
    const result = invoke(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Cron configuration validation failed.\n');
  }
  writeFileSync(file, '{"invalid":"private-example"}');
  assert.equal(invoke(file).stderr, 'Cron configuration validation failed.\n');
});

test('HTTPS pins the validated DNS answer, preserves hostname and verifies TLS', async (t) => {
  const definition = resolvedProbe(t);
  const calls = mockNetwork(t, { answers: [ipv6, ipv4] });
  assert.deepEqual(await runProbe(definition), expected('healthy', 'expected_response'));
  assert.deepEqual(calls.dns, [{ host: 'service.example.invalid', options: { all: true, verbatim: true } }]);
  assert.equal(calls.http.length, 0);
  const [options] = calls.https;
  assert.equal(options.hostname, 'service.example.invalid');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.servername, 'service.example.invalid');
  assert.equal(options.insecureHTTPParser, false);
  assert.equal(options.agent, false);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.family, 6);
  assert.equal(options.path, '/health');
  assert.equal(options.maxHeaderSize, 16 * 1024);
  assert(calls.requests[0].destroyed);
});

test('the connector receives only the pinned address and never re-resolves', async (t) => {
  const definition = resolvedProbe(t);
  const calls = mockNetwork(t, {
    answers: [ipv4, ipv6],
    respond(request, callback) {
      const options = calls.https[0];
      options.lookup(options.hostname, { family: 4 }, (error, address, family) => {
        assert.ifError(error);
        assert.deepEqual({ address, family }, ipv4);
      });
      options.lookup(options.hostname, { all: true }, (error, answers) => {
        assert.ifError(error);
        assert.deepEqual(answers, [ipv4]);
      });
      options.lookup('other.example.invalid', {}, (error) => assert(error));
      options.lookup(options.hostname, { family: 6 }, (error) => assert(error));
      sendResponse(callback);
    },
  });
  assert.deepEqual(await runProbe(definition), expected('healthy', 'expected_response'));
  assert.equal(calls.dns.length, 1);
  assert.equal(calls.https.length, 1);
});

test('DNS denies an unauthorized answer, mixed answers, mapped addresses and family mismatches', async (t) => {
  const definition = resolvedProbe(t);
  let answers;
  const calls = mockNetwork(t, { lookup: (callback) => callback(null, answers) });
  for (const candidates of [
    [{ address: '192.0.3.1', family: 4 }],
    [ipv4, { address: '2001:db8:2::1', family: 6 }],
    [{ address: '::ffff:192.0.2.17', family: 6 }],
    [{ address: ipv4.address, family: 6 }],
    [{ address: 'fe80::1%en0', family: 6 }],
    [{ address: '0.0.0.0', family: 4 }],
  ]) {
    answers = candidates;
    assert.deepEqual(await runProbe(definition), expected('error', 'address_not_allowed'));
  }
  answers = [];
  assert.deepEqual(await runProbe(definition), expected('error', 'dns_failed'));
  assert.equal(calls.https.length + calls.http.length, 0);
});

test('DNS failure is a sanitized check error and opens no request', async (t) => {
  const definition = resolvedProbe(t);
  const calls = mockNetwork(t, { lookup: (callback) => callback(new Error('private-example')) });
  assert.deepEqual(await runProbe(definition), expected('error', 'dns_failed'));
  assert.equal(calls.https.length + calls.http.length, 0);
});

test('literal IPv4 and IPv6 use their authorized exact CIDR without DNS', async (t) => {
  const calls = mockNetwork(t);
  for (const [host, cidr] of [
    ['192.0.2.17:8080', '192.0.2.17/32'],
    ['[2001:db8:1::17]:8080', '2001:db8:1::17/128'],
  ]) {
    const definition = resolvedProbe(t, (config, probe, target) => {
      target.origin = origin(host, 'http:');
      target.allowedCidrs = [cidr];
      probe.method = 'HEAD';
    });
    assert.deepEqual(await runProbe(definition), expected('healthy', 'expected_response'));
  }
  assert.equal(calls.dns.length, 0);
  assert.deepEqual(
    calls.http.map((item) => [item.hostname, item.port, item.method]),
    [
      ['192.0.2.17', '8080', 'HEAD'],
      ['2001:db8:1::17', '8080', 'HEAD'],
    ],
  );
});

test('status, redirects, transport errors and response limits are classified without leaking content', async (t) => {
  const definition = resolvedProbe(t);
  let respond;
  const calls = mockNetwork(t, { respond: (...args) => respond(...args) });
  const cases = [
    [{ status: 503, chunks: ['private-example'] }, expected('unhealthy', 'http_status_503')],
    [
      { status: 302, headers: { location: origin('different.example.invalid') } },
      expected('unhealthy', 'redirect'),
    ],
    [{ headers: { 'content-length': String(64 * 1024 + 1) }, hold: true }, expected('error', 'response_too_large')],
    [
      { chunks: [Buffer.alloc(32 * 1024), Buffer.alloc(32 * 1024 + 1)], hold: true },
      expected('error', 'response_too_large'),
    ],
    [{ chunks: [Buffer.alloc(64 * 1024)] }, expected('healthy', 'expected_response')],
    [{ complete: false }, expected('error', 'invalid_response')],
  ];
  for (const [input, result] of cases) {
    let response;
    respond = (request, callback) => {
      response = sendResponse(callback, input);
    };
    assert.deepEqual(await runProbe(definition), result);
    assert(response.destroyed);
    assert(calls.requests.at(-1).destroyed);
  }
  assert.equal(calls.https.length, cases.length);
  assert.equal(calls.dns.length, cases.length);
  respond = (request, callback) => {
    const response = sendResponse(callback, { hold: true });
    response.emit('aborted');
  };
  assert.deepEqual(await runProbe(definition), expected('error', 'invalid_response'));
  for (const [code, result] of [
    ['ECONNREFUSED', expected('unhealthy', 'connection_refused')],
    ['ETIMEDOUT', expected('unhealthy', 'timeout')],
    ['HPE_HEADER_OVERFLOW', expected('error', 'response_headers_too_large')],
    ['HPE_INVALID_HEADER_TOKEN', expected('error', 'invalid_response')],
    ['ERR_TLS_CERT_ALTNAME_INVALID', expected('error', 'tls_failed')],
  ]) {
    respond = (request) => request.emit('error', Object.assign(new Error('private-example'), { code }));
    assert.deepEqual(await runProbe(definition), result);
  }
});

test('optional JSON rule checks only the authorized scalar and never returns the body', async (t) => {
  const definition = resolvedProbe(t, (config, probe) => {
    probe.expectedJson = { field: 'status', equals: 'ok' };
  });
  let input;
  mockNetwork(t, { respond: (request, callback) => sendResponse(callback, input) });
  for (const [body, result] of [
    ['{"status":"ok","private":"example"}', expected('healthy', 'expected_response')],
    ['{"status":"down"}', expected('unhealthy', 'response_mismatch')],
    ['{}', expected('unhealthy', 'response_mismatch')],
    ['invalid private-example', expected('error', 'invalid_response')],
    ['["ok"]', expected('error', 'invalid_response')],
  ]) {
    input = { chunks: [body] };
    assert.deepEqual(await runProbe(definition), result);
  }
  input = { chunks: ['{"status":"ok"}'], headers: { 'content-encoding': 'gzip' } };
  assert.deepEqual(await runProbe(definition), expected('error', 'invalid_response'));
});

test('HEAD permits a large representation length while bounding the actual response', async (t) => {
  const definition = resolvedProbe(t, (config, probe) => {
    probe.method = 'HEAD';
  });
  mockNetwork(t, {
    respond: (request, callback) => sendResponse(callback, { headers: { 'content-length': '1000000' } }),
  });
  assert.deepEqual(await runProbe(definition), expected('healthy', 'expected_response'));
});

test('deadline covers DNS, connection and body, and late DNS cannot start HTTP', async (t) => {
  const definition = resolvedProbe(t, (config, probe) => {
    probe.timeoutSeconds = 1;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let dnsCallback, response;
  const calls = mockNetwork(t, {
    lookup: (callback) => {
      dnsCallback = callback;
    },
    respond: (request, callback) => {
      if (calls.requests.length === 2) response = sendResponse(callback, { hold: true });
    },
  });
  let pending = runProbe(definition);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pending, expected('error', 'dns_timeout'));
  dnsCallback(null, [ipv4]);
  assert.equal(calls.https.length, 0);
  pending = runProbe(definition);
  dnsCallback(null, [ipv4]);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pending, expected('unhealthy', 'timeout'));
  assert(calls.requests[0].destroyed);
  pending = runProbe(definition);
  dnsCallback(null, [ipv4]);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pending, expected('unhealthy', 'timeout'));
  assert(response.destroyed);
  assert(calls.requests[1].destroyed);
});

test('revocation aborts before DNS, during DNS and during HTTP; stale callbacks cannot restart the check', async (t) => {
  const definition = resolvedProbe(t);
  let dnsCallback, response;
  const calls = mockNetwork(t, {
    lookup: (callback) => {
      dnsCallback = callback;
    },
    respond: (request, callback) => {
      response = sendResponse(callback, { hold: true });
    },
  });
  let controller = new AbortController();
  controller.abort('private-example');
  assert.deepEqual(await runProbe(definition, controller.signal), expected('error', 'aborted'));
  assert.equal(calls.dns.length, 0);
  controller = new AbortController();
  let pending = runProbe(definition, controller.signal);
  controller.abort();
  assert.deepEqual(await pending, expected('error', 'aborted'));
  dnsCallback(null, [ipv4]);
  assert.equal(calls.https.length, 0);
  controller = new AbortController();
  pending = runProbe(definition, controller.signal);
  dnsCallback(null, [ipv4]);
  controller.abort();
  assert.deepEqual(await pending, expected('error', 'aborted'));
  assert(response.destroyed);
  assert(calls.requests[0].destroyed);
  calls.requests[0].emit('error', new Error('late event'));
  assert.deepEqual(await runProbe({ ...definition, path: '/other' }), expected('error', 'invalid_probe'));
  assert.equal(calls.dns.length, 2);
});
