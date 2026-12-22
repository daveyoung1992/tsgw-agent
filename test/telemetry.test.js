import assert from 'node:assert/strict';
import { test } from 'node:test';
import { snapshot } from '../src/telemetry.js';

const gateway = 'https://gateway.example.invalid:8443/v1';
const otherGateway = 'https://other.example.invalid/v1';
const quotaUrl = gateway + '/magpie/quotas';
const modelUrl = gateway + '/models';
const unknown = { quotas: {}, models: {}, asOf: null };
const json = data => Response.json({ data });

function setup(t, fetch, now = Date.UTC(2030, 0, 1)) {
  for (const name of ['MAGPIE_BASE_URL', 'MAGPIE_GATEWAY_KEY']) {
    const original = process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  process.env.MAGPIE_BASE_URL = gateway + '/';
  delete process.env.MAGPIE_GATEWAY_KEY;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', fetch);
  return { advance: ms => { now += ms; } };
}

test('normalizes live-shaped percentage windows and model capabilities', async t => {
  const reset = '2030-01-02T00:00:00Z';
  const otherReset = '2030-01-03T00:00:00Z';
  setup(t, async (url, options) => {
    assert.ok([quotaUrl, modelUrl].includes(url));
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    if (url === modelUrl) return json([
      { id: 'auto/fixture-worker', reasoning_levels: ['low', 'high', 'max'], tool_call: true,
        modalities: { input: ['text', 'image'], output: ['text'] } },
      { id: 'magpie/auto/sample', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }],
        tool_call: false, modalities: { input: ['text'], output: ['image'] } },
    ]);
    return json([
      { provider: 'primary-plan', kind: 'subscription', windows: [
        { remaining: 92, resetsAt: otherReset }, { remaining: 22, resetsAt: reset },
      ] },
      { provider: 'primary-plan', kind: 'subscription', windows: [
        { remaining: 70, resetsAt: reset }, { remaining: 55, resetsAt: otherReset },
        { remaining: 0, credits: true },
      ] },
      { provider: 'remote/plan', windows: [{ remaining: 0 }] },
      { provider: 'weekly', windows: [{ name: '7 days', remaining: 95, credits: true }] },
      { provider: 'workbuddy', windows: [
        { name: 'Extra credits', remaining: 1, aside: true },
        { name: 'Weekly', remaining: 2 },
        { name: 'Total credits', limit: 400, amount: 160, remaining: 40, resetsAt: reset },
      ] },
      { provider: 'weekly-plan', windows: [{ name: 'Weekly', limit: 500, remaining: 23.5 }] },
      { provider: 'unlimited-plan', kind: 'free', windows: [{ unlimited: true, remaining: 100 }] },
      { provider: 'unavailable-plan', error: 'fixture error', windows: [{ remaining: 99 }] },
      { provider: 'invalid-plan', windows: [{ remaining: '50' }, { remaining: 101 }] },
    ]);
  });
  process.env.MAGPIE_GATEWAY_KEY = 'fixture-key';
  const actual = await snapshot();
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(actual, {
    quotas: {
      'primary-plan': { remaining: 55, resetAt: Date.parse(otherReset) },
      'remote/plan': { remaining: 0, resetAt: null },
      weekly: { remaining: 95, resetAt: null },
      workbuddy: { remaining: 40, resetAt: Date.parse(reset) },
      'weekly-plan': { remaining: 23.5, resetAt: null },
      'unlimited-plan': { remaining: null, resetAt: null },
      'unavailable-plan': { remaining: null, resetAt: null },
      'invalid-plan': { remaining: null, resetAt: null },
    },
    models: {
      'auto/fixture-worker': { levels: ['low', 'high', 'max'], image: true, tools: true },
      'auto/sample': { levels: ['none', 'low'], image: false, tools: false },
    },
    asOf: Date.now(),
  });
});

test('shares in-flight reads and keeps caller cancellation local', async t => {
  const responses = new Map();
  setup(t, (url, options) => new Promise(resolve => responses.set(url, { resolve, options })));
  process.env.MAGPIE_GATEWAY_KEY = 'concurrency-key';
  const controller = new AbortController();
  const cancelled = snapshot(controller.signal);
  const live = snapshot();
  controller.abort();
  assert.deepEqual(await cancelled, unknown);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(responses.get(quotaUrl).options.signal.aborted, false);
  responses.get(quotaUrl).resolve(json([{ provider: 'primary-plan', windows: [{ remaining: 10 }] }]));
  responses.get(modelUrl).resolve(json([{ id: 'auto/fixture' }]));
  const result = await live;
  assert.equal(result.quotas['primary-plan'].remaining, 10);
  result.quotas['primary-plan'].remaining = 0;
  assert.equal((await snapshot()).quotas['primary-plan'].remaining, 10);
  assert.equal(fetch.mock.callCount(), 2);
  delete process.env.MAGPIE_GATEWAY_KEY;
  assert.deepEqual(await snapshot(), unknown);
  assert.equal(fetch.mock.callCount(), 2);
});

test('returns partial data, retries failures and drops the expired cache', async t => {
  let failModel = true;
  let failQuota = false;
  const { advance } = setup(t, async url => {
    if (url === quotaUrl) {
      return failQuota ? new Response(null, { status: 302, headers: { Location: 'https://example.invalid' } }) :
        json([{ provider: 'weekly-plan', windows: [{ remaining: 50 }] }]);
    }
    return failModel ? Response.json({ unexpected: [] }) : json([{ id: 'auto/example' }]);
  });
  process.env.MAGPIE_GATEWAY_KEY = 'partial-key';
  const first = await snapshot();
  assert.deepEqual(first.models, {});
  assert.equal(first.quotas['weekly-plan'].remaining, 50);
  failModel = false;
  advance(60_000);
  assert.equal((await snapshot()).asOf, first.asOf);
  assert.equal(fetch.mock.callCount(), 3);
  failQuota = true;
  advance(60_000);
  assert.deepEqual(await snapshot(), {
    quotas: {}, models: { 'auto/example': { levels: [], image: false, tools: false } },
    asOf: first.asOf + 60_000,
  });
  assert.equal(fetch.mock.callCount(), 4);
});

test('refreshes at a quota reset and treats an already expired account as unknown', async t => {
  const reset = '2030-01-01T00:00:01Z';
  const { advance } = setup(t, async url => url === modelUrl ? json([]) : json([
    { provider: 'primary-plan', windows: [{ remaining: 10, resetsAt: reset }, { remaining: 80 }] },
  ]));
  process.env.MAGPIE_GATEWAY_KEY = 'reset-key';
  assert.equal((await snapshot()).quotas['primary-plan'].remaining, 10);
  advance(1000);
  assert.deepEqual((await snapshot()).quotas['primary-plan'], { remaining: null, resetAt: null });
  assert.equal(fetch.mock.callCount(), 3);
});

test('aborts a stalled response body within the endpoint deadline', async t => {
  const timer = setTimeout(() => {}, 3000);
  t.after(() => clearTimeout(timer));
  setup(t, async (url, { signal }) => url === modelUrl ? json([{ id: 'auto/quick' }]) : {
    ok: true,
    json: () => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  process.env.MAGPIE_GATEWAY_KEY = 'timeout-key';
  const start = performance.now();
  const result = await snapshot();
  assert.ok(performance.now() - start < 2000);
  assert.deepEqual(result.quotas, {});
  assert.ok(result.models['auto/quick']);
});

test('skips network with missing configuration or an already aborted caller', async t => {
  setup(t, async () => json([]));
  assert.deepEqual(await snapshot(), unknown);
  process.env.MAGPIE_GATEWAY_KEY = '   ';
  assert.deepEqual(await snapshot(), unknown);
  process.env.MAGPIE_GATEWAY_KEY = 'offline-key';
  delete process.env.MAGPIE_BASE_URL;
  assert.deepEqual(await snapshot(), unknown);
  process.env.MAGPIE_BASE_URL = gateway;
  assert.deepEqual(await snapshot(AbortSignal.abort()), unknown);
  assert.equal(fetch.mock.callCount(), 0);
});

test('rejects malformed and disguised base URLs without network or cached data', async t => {
  setup(t, async () => json([{ id: 'auto/cached' }]));
  process.env.MAGPIE_GATEWAY_KEY = 'validation-key';
  assert.ok((await snapshot()).models['auto/cached']);
  for (const value of [
    '', '   ', 'http://gateway.example.invalid/v1', '//gateway.example.invalid/v1',
    'https:///gateway.example.invalid/v1', 'https://gateway.example.invalid',
    'https://gateway.example.invalid:/v1', 'https://gateway.example.invalid:65536/v1',
    'https://username@gateway.example.invalid/v1', 'https://@gateway.example.invalid/v1',
    'https://gateway.example.invalid/v1?', 'https://gateway.example.invalid/v1#',
    'https://gateway.example.invalid/v1?x=1', 'https://gateway.example.invalid/v1#anchor',
    'https://gateway.example.invalid/V1', 'https://gateway.example.invalid/%761',
    'https://gateway.example.invalid/staging/../v1', 'https://gateway.example.invalid/%2e/v1',
    'https://gateway.example.invalid//v1', 'https://gateway.example.invalid/v1//',
    'https://gateway.example.invalid/v1/models', 'https://gateway.example.invalid/v1%2f',
    'https://gateway.example.invalid\\v1', 'https://gateway.example.invalid\t/v1',
    ' https://gateway.example.invalid/v1', 'https://gateway.example.invalid/v1\n',
  ]) {
    process.env.MAGPIE_BASE_URL = value;
    assert.deepEqual(await snapshot(), unknown, JSON.stringify(value));
  }
  assert.equal(fetch.mock.callCount(), 2);
  process.env.MAGPIE_BASE_URL = gateway;
  assert.ok((await snapshot()).models['auto/cached']);
  assert.equal(fetch.mock.callCount(), 4);
});

test('refreshes both endpoints when the URL or key changes', async t => {
  setup(t, async () => json([]));
  process.env.MAGPIE_GATEWAY_KEY = 'first-key';
  await snapshot();
  process.env.MAGPIE_BASE_URL = gateway;
  await snapshot();
  assert.equal(fetch.mock.callCount(), 2);

  process.env.MAGPIE_BASE_URL = otherGateway;
  await snapshot();
  process.env.MAGPIE_GATEWAY_KEY = 'second-key';
  await snapshot();
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, options] }) => [url, options.headers.Authorization]), [
    [quotaUrl, 'Bearer first-key'],
    [modelUrl, 'Bearer first-key'],
    [otherGateway + '/magpie/quotas', 'Bearer first-key'],
    [otherGateway + '/models', 'Bearer first-key'],
    [otherGateway + '/magpie/quotas', 'Bearer second-key'],
    [otherGateway + '/models', 'Bearer second-key'],
  ]);
});

for (const [name, value] of [['MAGPIE_BASE_URL', otherGateway], ['MAGPIE_GATEWAY_KEY', 'second-key']]) {
  test(`isolates in-flight reads when ${name} changes`, async t => {
    const responses = [];
    setup(t, () => {
      const pending = Promise.withResolvers();
      responses.push(pending.resolve);
      return pending.promise;
    });
    process.env.MAGPIE_GATEWAY_KEY = 'first-key';
    const first = snapshot();
    process.env[name] = value;
    const second = snapshot();
    assert.equal(fetch.mock.callCount(), 4);

    responses[2](json([{ provider: 'fixture', windows: [{ remaining: 90 }] }]));
    responses[3](json([{ id: 'auto/second' }]));
    const current = await second;
    assert.equal(current.quotas.fixture.remaining, 90);
    assert.deepEqual(Object.keys(current.models), ['auto/second']);

    responses[0](json([{ provider: 'fixture', windows: [{ remaining: 10 }] }]));
    responses[1](json([{ id: 'auto/first' }]));
    assert.deepEqual(await first, unknown);
    assert.deepEqual(await snapshot(), current);
    assert.equal(fetch.mock.callCount(), 4);
  });
}

test('discards pending data if the configured URL changes before any new snapshot', async t => {
  const response = Promise.withResolvers();
  setup(t, () => response.promise.then(() => json([{ id: 'auto/first' }])));
  process.env.MAGPIE_GATEWAY_KEY = 'pending-key';
  const pending = snapshot();
  process.env.MAGPIE_BASE_URL = otherGateway;
  response.resolve();
  assert.deepEqual(await pending, unknown);
  assert.equal(fetch.mock.callCount(), 2);
});
