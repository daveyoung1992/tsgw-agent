import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import test from 'node:test';
import { planTeam, validateSeat, validateTeam } from '../src/core/discussion-team.js';
import { parsePolicy } from '../src/policy.js';

const bands = row => [row, row, row];
const roster = [
  { id: 'A', role: 'review', prompt: 'Independent review of the proposal.', description: 'Review' },
  { id: 'B', role: 'plan', prompt: 'Outline the verification steps.', description: 'Verification' },
];

function fixture(t, configure = () => {}) {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const connect = t.mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected socket connection'));
  t.after(() => {
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 0);
  });
  const models = Object.fromEntries(['alpha', 'beta', 'gamma', 'free', 'mix', 'paid'].map(alias => [alias, {
    model: `local-provider/route/${alias}`, family: alias, levels: ['low', 'medium', 'high'],
    plans: ['subscription'], free: [],
  }]));
  Object.assign(models.free, { plans: [], free: ['free-pool'] });
  Object.assign(models.mix, { plans: [], fallback: 'mixed' });
  Object.assign(models.paid, { plans: [], fallback: 'metered' });
  const row = 'alpha:high beta:high gamma:high free:high mix:high paid:high';
  const config = {
    timeoutMs: 1000, classificationMs: 100, liveMagpie: false, selectors: ['alpha'], models, reserve: bands(''),
    roles: Object.fromEntries(['general-purpose', 'review', 'plan', 'investigate', 'research'].map(role => [role, bands(row)])),
  };
  configure(config);
  const rows = Object.fromEntries(Object.entries(models).map(([alias, spec]) => {
    const slash = spec.model.indexOf('/');
    return [alias, { provider: spec.model.slice(0, slash), id: spec.model.slice(slash + 1),
      input: ['text'], contextWindow: 128_000 }];
  }));
  let available = Object.values(rows);
  let session = 'session-a';
  const requests = [];
  const ctx = {
    sessionManager: { getSessionId: () => session },
    modelRegistry: {
      async getAvailableOfType(type, provider, { signal }) {
        assert.equal(type, 'chat');
        signal.throwIfAborted();
        requests.push(provider);
        return available.filter(model => model.provider === provider);
      },
      streamSimple() { assert.fail('Unexpected inference'); },
    },
  };
  const options = { config: parsePolicy(config), supported: () => ['low', 'medium', 'high'],
    permitted: (role, context) => context === ctx && roster.some(seat => seat.role === role) };
  return {
    ctx, options, rows, requests,
    available: (...models) => { available = models; },
    session: id => { session = id; },
    withConfig: update => {
      const raw = structuredClone(config);
      update(raw);
      return { ...options, config: parsePolicy(raw) };
    },
  };
}

const picks = plan => plan.assignments.map(({ model, family, price }) => [model, family, price]);
const pick = (model, level = 'high', price = 1, family = model) => [`local-provider/route/${model}:${level}`, family, price];

test('maximizes coverage for a restricted seat and reports the selected IDs and configured families', async t => {
  const { ctx, options } = fixture(t, raw => {
    raw.roles.review = bands('alpha:high beta:high gamma:high');
    raw.roles.plan = bands('alpha:high');
    raw.models.beta.family = raw.models.alpha.family;
  });
  const settings = { ...options, hostFamily: 'alpha', avoidFamily: 'elsewhere', distinct: true };
  const team = await planTeam(ctx, roster, settings);
  assert.deepEqual(team, {
    assignments: [
      { id: 'A', role: 'review', model: 'local-provider/route/gamma:high', family: 'gamma', price: 1 },
      { id: 'B', role: 'plan', model: 'local-provider/route/alpha:high', family: 'alpha', price: 1 },
    ],
    families: 2, baselineFamilies: 1, hostRepeats: 1,
  });
  assert.equal(await validateTeam(ctx, roster, team, settings), true);
});

test('preserves each baseline price and effort and refuses mixed and metered fallback', async t => {
  const { ctx, options, rows, available, withConfig } = fixture(t, raw => {
    raw.roles.review = raw.roles.plan = bands('alpha:high beta:low free:high mix:high paid:high');
  });
  assert.deepEqual(picks(await planTeam(ctx, roster, options)), [pick('alpha'), pick('alpha')]);
  await assert.rejects(planTeam(ctx, roster, { ...options, distinct: true }), /distinct-unavailable/);
  const twoPrices = withConfig(raw => { raw.roles.plan = bands('free:medium'); });
  assert.deepEqual(picks(await planTeam(ctx, roster, twoPrices)), [pick('alpha'), pick('free', 'medium', 3)]);
  available({ ...rows.alpha, available: false }, { ...rows.beta, disabled: true }, rows.mix, rows.paid);
  await assert.rejects(planTeam(ctx, roster, options), /no-complete-assignment/);
  available(rows.mix, rows.paid);
  await assert.rejects(planTeam(ctx, roster, options), /no-complete-assignment/);
});

test('does not assign SDK virtual entries whose actual model can change at every request', async t => {
  const { ctx, options, rows, available } = fixture(t);
  const team = await planTeam(ctx, roster, options);
  available({ ...rows.alpha, api: 'pi-virtual' }, rows.beta);
  await assert.rejects(validateSeat(ctx, roster, team, 'A', options), /seat is stale/);
  assert.deepEqual(picks(await planTeam(ctx, roster, options)), [pick('beta'), pick('beta')]);
});

test('uses assess bands and pauses when scope rules out the high-risk effort', async t => {
  const { ctx, options, rows } = fixture(t, raw => {
    raw.roles.research = raw.roles.plan = ['alpha:low', 'beta:medium', 'gamma:high'];
  });
  const seats = [{ ...roster[0], role: 'research', prompt: 'List files.', description: '' },
    { ...roster[1], prompt: 'Plan a schema migration.' }];
  const settings = { ...options, permitted: () => true };
  const team = await planTeam(ctx, seats, settings);
  assert.deepEqual(picks(team), [pick('alpha', 'low'), pick('gamma')]);
  ctx.scopedModels = [{ model: rows.alpha }, { model: rows.beta }, { model: rows.gamma, thinkingLevel: 'medium' }];
  await assert.rejects(validateSeat(ctx, seats, team, 'B', settings), /seat is stale/);
  await assert.rejects(planTeam(ctx, seats, settings), /no-complete-assignment/);
});

test('enforces image, long-context and literal collision rules on planning and seat validation', async t => {
  const { ctx, options, rows, available } = fixture(t);
  const seats = [{ ...roster[0], prompt: 'Independent architecture review of the screenshot in a large repo.' }, roster[1]];
  rows.alpha.input.push('image');
  rows.beta.contextWindow = 800_000;
  rows.gamma.input.push('image');
  rows.gamma.contextWindow = 800_000;
  const team = await planTeam(ctx, seats, options);
  assert.deepEqual(picks(team), [pick('gamma'), pick('alpha')]);

  const check = () => validateSeat(ctx, seats, team, 'A', options);
  available(rows.alpha, rows.beta, { ...rows.gamma, input: ['text'] });
  await assert.rejects(check(), /seat is stale/);
  available(rows.alpha, rows.beta, { ...rows.gamma, contextWindow: 399_999 });
  await assert.rejects(check(), /seat is stale/);
  available(rows.alpha, rows.beta, rows.gamma, { ...rows.gamma, id: rows.gamma.id + ':high' });
  await assert.rejects(check(), /seat is stale/);
  await assert.rejects(planTeam(ctx, seats, options), /no-complete-assignment/);
  available(rows.alpha, rows.beta, rows.gamma);
  ctx.modelRegistry.find = (provider, id) => provider === rows.gamma.provider && id === rows.gamma.id + ':high';
  await assert.rejects(check(), /seat is stale/);
  ctx.modelRegistry.find = () => undefined;
  assert.equal(await check(), true);
});

test('a review obeys the current avoid family and cannot switch price or effort to satisfy it', async t => {
  const { ctx, options, rows, available } = fixture(t);
  const settings = { ...options, hostFamily: 'alpha' };
  const team = await planTeam(ctx, roster, settings);
  assert.equal(team.assignments[0].family, 'beta');
  await assert.rejects(validateSeat(ctx, roster, team, 'A', { ...settings, avoidFamily: 'beta' }), /seat is stale/);
  assert.equal((await planTeam(ctx, roster, { ...settings, avoidFamily: 'beta' })).assignments[0].family, 'alpha');
  available(rows.alpha, rows.free, rows.mix, rows.paid);
  await assert.rejects(planTeam(ctx, roster, settings), /no-complete-assignment/);
  await assert.rejects(validateSeat(ctx, roster, team, 'A', settings), /seat is stale/);
});

test('first dispatch rejects a changed snapshot, while continuation ignores unrelated changes', async t => {
  const { ctx, options, rows, requests, available, withConfig, session } = fixture(t, raw => {
    raw.models.beta.model = 'other-provider/route/beta';
  });
  const team = await planTeam(ctx, roster, { ...options, distinct: true });
  assert.equal(team.assignments[0].family, 'alpha');
  assert.equal(team.assignments[1].model, 'other-provider/route/beta:high');
  available(rows.gamma, rows.alpha);
  const settings = withConfig(raw => { raw.roles.review = bands('gamma:high alpha:high'); });
  await assert.rejects(validateTeam(ctx, roster, team, settings), /stale/);
  const before = requests.length;
  assert.equal(await validateSeat(ctx, roster, team, 'A', settings), true);
  assert.deepEqual(requests.slice(before), ['local-provider']);
  await assert.rejects(validateSeat(ctx, roster, team, 'B', settings), /seat is stale/);
  assert.equal(team.assignments[1].model, 'other-provider/route/beta:high');

  const check = settings => validateSeat(ctx, roster, team, 'A', settings);
  await assert.rejects(check(withConfig(raw => { raw.roles.review = bands('gamma:high'); })), /seat is stale/);
  await assert.rejects(check(withConfig(raw => { Object.assign(raw.models.alpha, { plans: [], free: ['free-pool'] }); })), /seat is stale/);
  await assert.rejects(check(withConfig(raw => { raw.models.alpha.family = 'new-family'; })), /seat is stale/);
  ctx.scopedModels = [{ model: rows.gamma }, { model: rows.alpha, thinkingLevel: 'low' }];
  await assert.rejects(check(settings), /seat is stale/);
  ctx.scopedModels = [{ model: rows.alpha, thinkingLevel: 'high' }];
  assert.equal(await check(settings), true);
  session('session-b');
  await assert.rejects(check(settings), /plan is stale/);
});

test('requires the original untouched plan and rechecks fresh approval for the addressed seat', async t => {
  const { ctx, options, requests } = fixture(t);
  const team = await planTeam(ctx, roster, options);
  await assert.rejects(validateTeam(ctx, roster, structuredClone(team), options), /Unknown team plan/);
  await assert.rejects(validateSeat(ctx, roster, team, 'C', options), /Unknown team seat/);
  const changed = [roster[0], { ...roster[1], prompt: 'A different registered task.' }];
  await assert.rejects(validateSeat(ctx, changed, team, 'B', options), /plan is stale/);
  const originalModel = team.assignments[0].model;
  team.assignments[0].model = team.assignments[1].model;
  await assert.rejects(validateSeat(ctx, roster, team, 'A', options), /plan is stale/);
  team.assignments[0].model = originalModel;

  const allowed = new Set(['review', 'plan']);
  const settings = { ...options, permitted: role => allowed.has(role) };
  allowed.delete('plan');
  const before = requests.length;
  await assert.rejects(validateTeam(ctx, roster, team, settings), /not authorized/);
  await assert.rejects(validateSeat(ctx, roster, team, 'B', settings), /not authorized/);
  assert.equal(requests.length, before);
  assert.equal(await validateSeat(ctx, roster, team, 'A', settings), true);
  assert.equal(allowed.has('plan'), false);
  allowed.add('plan');
  assert.equal(await validateSeat(ctx, roster, team, 'B', settings), true);
});

test('rejects approval that expires during a fresh catalog lookup', async t => {
  const { ctx, options } = fixture(t);
  const team = await planTeam(ctx, roster, options);
  const list = ctx.modelRegistry.getAvailableOfType;
  for (const validate of [settings => validateTeam(ctx, roster, team, settings),
    settings => validateSeat(ctx, roster, team, 'A', settings)]) {
    const pending = Promise.withResolvers();
    let now = 0;
    const settings = { ...options, permitted: () => now < 10 };
    ctx.modelRegistry.getAvailableOfType = async (...args) => {
      await pending.promise;
      return list(...args);
    };
    const checking = validate(settings);
    now = 10;
    pending.resolve();
    await assert.rejects(checking, /not authorized/);
  }
});

test('liveMagpie uses unknown subscription tier when the gateway is unavailable offline', async t => {
  const key = process.env.MAGPIE_GATEWAY_KEY;
  delete process.env.MAGPIE_GATEWAY_KEY;
  t.after(() => { if (key !== undefined) process.env.MAGPIE_GATEWAY_KEY = key; });
  const { ctx, options } = fixture(t, raw => {
    raw.liveMagpie = true;
    for (const spec of Object.values(raw.models)) spec.model = spec.model.replace('local-provider/', 'magpie/');
  });
  const team = await planTeam(ctx, roster, options);
  assert.deepEqual(team.assignments.map(({ model, price }) => [model, price]), [
    ['magpie/route/alpha:high', 1], ['magpie/route/beta:high', 1],
  ]);
  assert.equal(await validateSeat(ctx, roster, team, 'A', options), true);
});
