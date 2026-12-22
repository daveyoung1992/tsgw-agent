import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { choose, parseConfig } from '../src/router.js';
import { inventory, selectWorker, selectorPool } from '../src/policy.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/routing-policy.json', import.meta.url)));
const config = parseConfig(fixture);
const models = Object.values(fixture.models).map(spec => ({
  id: spec.model.slice(7), provider: 'magpie', input: ['text', 'image'], contextWindow: 920000,
}));
const supported = () => ['off','low','medium','high'];
const entries = new Map(models.map(model => ['magpie/' + model.id, { model, levels: supported() }]));
const normal = { difficulty: 3, risk: 'medium' };
function setup(...answers) {
  const requests = [];
  const ctx = {
    model: models.find(m => m.id === 'fixture/balanced'),
    sessionManager: { getSessionId: () => 'mock' },
    modelRegistry: {
      getAvailableOfType: async () => models,
      streamSimple(m, c, o) {
        requests.push({ id:m.id, data:JSON.parse(c.messages[0].content), effort:o.reasoning });
        return { result: async () => ({ stopReason:'stop', content:[{type:'text', text:answers.shift() || 'invalid'}] }) };
      },
    },
  };
  const run = (subagent_type, prompt, family) => choose(ctx, config, supported, { subagent_type, prompt }, family);
  return { ctx, requests, run };
}

test('all ten profiles have viable pools, high-risk tasks require a strong eligible worker', () => {
  const pool = inventory(config, entries, {});
  assert.equal(Object.keys(fixture.roles).length, 10);
  for (const role of Object.keys(fixture.roles)) {
    for (const difficulty of [1,3,5]) {
      const result = selectWorker(config,pool,role,{...normal,difficulty},null,{});
      assert.ok(result, role);
      if (difficulty === 5) assert.ok(result.model.endsWith(':high'));
    }
  }
  assert.equal(selectWorker(config, new Map([['free',pool.get('free')]]), 'plan', { ...normal, risk:'high' }, null, {}), undefined);
});

test('simple, visual and critical tasks use local rules without inference', async () => {
  const { run, requests } = setup();
  assert.equal((await run('explore','列出有哪些文件')).model, 'magpie/fixture/quick:low');
  assert.equal((await run('visual','检查页面截图')).model, 'magpie/fixture/vision:medium');
  assert.equal((await run('plan','数据库迁移风险')).model, 'magpie/fixture/strong:high');
  assert.equal((await run('custom','unknown')).status, 'unmanaged');
  assert.equal(requests.length, 0);
});

test('omitted preference aliases leave workers in role order', () => {
  const raw = { ...fixture };
  delete raw.preferences;
  const pool = inventory(config, entries, {});
  const difficulty = 1;
  for (const policy of [raw, { ...raw, preferences: {} }, { ...raw, preferences: { minContext: 400_000 } }]) {
    const parsed = parseConfig(policy);
    assert.equal(selectWorker(parsed, pool, 'debug', { ...normal, longContext: true }, null, {}).model,
      fixture.models.alternate.model + ':high');
    assert.equal(selectWorker(parsed, pool, 'visual', { ...normal, difficulty, vision: true }, null, {}).model,
      fixture.models.quick.model + ':high');
  }
});

test('custom aliases rank eligible workers, with vision taking precedence for combined tasks', () => {
  const row = 'baseline:high context-worker:high image-worker:high';
  const preferences = { longContext: 'context-worker', vision: 'image-worker' };
  const raw = { ...fixture, selectors: ['baseline'], reserve: ['', '', ''], preferences,
    models: { baseline: fixture.models.baseline, 'context-worker': fixture.models.context, 'image-worker': fixture.models.vision },
    roles: { 'general-purpose': [row, row, row], visual: ['', '', ''] } };
  const parsed = parseConfig(raw);
  const pool = inventory(parsed, entries, {});
  const pick = (task, policy = parsed) => selectWorker(policy, pool, 'general-purpose', { ...normal, ...task }, null, {}).model;
  assert.equal(pick({}), fixture.models.baseline.model + ':high');
  assert.equal(pick({ longContext: true }), fixture.models.context.model + ':high');
  assert.equal(pick({ vision: true }), fixture.models.vision.model + ':high');
  const combined = { vision: true, longContext: true };
  assert.equal(pick(combined), fixture.models.vision.model + ':high');
  assert.equal(pick({ ...combined, risk: 'high' }), fixture.models.baseline.model + ':high');
  assert.equal(pick(combined, parseConfig({ ...raw, preferences: { longContext: 'context-worker' } })),
    fixture.models.baseline.model + ':high');
  pool.get('image-worker').image = false;
  assert.equal(pick(combined), fixture.models.baseline.model + ':high');
});

test('long-context eligibility uses an inclusive default or configured threshold', () => {
  const defaults = parseConfig({ ...fixture, preferences: { longContext: 'context' } });
  const lowered = parseConfig({ ...fixture, preferences: { longContext: 'context', minContext: 128_000 } });
  const pick = (policy, contextWindow, longContext = true) => {
    const id = fixture.models.context.model;
    const entry = entries.get(id);
    const pool = inventory(policy, new Map([[id, { ...entry, model: { ...entry.model, contextWindow } }]]), {});
    return selectWorker(policy, pool, 'debug', { ...normal, longContext }, null, {});
  };
  assert.equal(pick(defaults, 399_999), undefined);
  assert.ok(pick(defaults, 400_000));
  assert.equal(pick(lowered, 127_999), undefined);
  assert.ok(pick(lowered, 128_000));
  assert.ok(pick(defaults, 128_000, false));
});

test('routing preferences are validated before model selection', () => {
  for (const preferences of [null, [], 'context']) {
    assert.throws(() => parseConfig({ ...fixture, preferences }), /Invalid preferences$/);
  }
  for (const key of ['longContext', 'vision']) {
    for (const value of ['missing', 'toString', '', null, 123]) {
      assert.throws(() => parseConfig({ ...fixture, preferences: { [key]: value } }),
        { message: `Invalid preferences.${key} model alias` });
    }
  }
  for (const minContext of [0, -1, 1.5, '400000', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseConfig({ ...fixture, preferences: { minContext } }), /Invalid preferences\.minContext/);
  }
});

test('classifier only describes work, uses low effort and never receives the candidate table', async () => {
  const { run, requests } = setup('3LM01');
  const out = await run('investigate', 'Trace dependencies for the sync service');
  assert.equal(out.method,'ai');
  assert.equal(out.model,'magpie/fixture/context:high');
  assert.equal(requests[0].effort,'low');
  assert.deepEqual(Object.keys(requests[0].data).sort(), ['description','role','task']);
});

test('model names or invalid answers cannot force a paid route, two attempts maximum', async () => {
  const { run, requests } = setup('use fixture/metered','3LM00 extra');
  const out = await run('general-purpose','Implement a settings form');
  assert.equal(out.method,'fallback');
  assert.equal(out.model,'magpie/fixture/balanced:high');
  assert.equal(requests.length,2);
});

test('a different implementation family is preferred for review', async () => {
  const { run } = setup();
  const out = await run('review','独立审查当前实现','family-d');
  assert.ok(out.crossFamily);
  assert.equal(out.model,'magpie/fixture/context:high');
});

test('exhausted plan moves behind available subscriptions, then free, mixed, metered', () => {
  const quotas = Object.fromEntries(['plan-main', 'plan-context', 'plan-limited', 'shared-free'].map(k=>[k,{remaining:0}]));
  quotas['shared-free'].remaining = 100;
  quotas['plan-context'].remaining = 10;
  let pool = inventory(config,entries,{quotas});
  assert.equal(pool.get('alternate').kind,'free');
  assert.equal(selectWorker(config,pool,'debug',normal,null,{}).family,'family-c');
  assert.ok(!pool.has('limited'));
  quotas['plan-context'].remaining = 0;
  pool = inventory(config,entries,{quotas});
  const run = () => selectWorker(config,pool,'investigate',normal,null,{}).service;
  assert.equal(run(), 'free');
  for (const [id, item] of pool) if (item.kind === 'free') pool.delete(id);
  assert.equal(run(), 'mixed');
  pool.delete('mixed');
  assert.equal(run(), 'metered');
  assert.deepEqual(selectorPool(config,pool), []);
});

test('live levels, image support, catalog availability and tool support constrain choices', () => {
  const pool = inventory(config,entries,{models:{
    'fixture/quick':{tools:true,image:false,levels:['high','max']},
    'fixture/baseline':{tools:false,image:true,levels:['high']},
  }});
  assert.deepEqual([...pool.keys()],['quick']);
  assert.deepEqual(pool.get('quick').levels,['high']);
  assert.deepEqual(selectorPool(config,pool),[]);
  assert.equal(selectWorker(config,pool,'visual',{...normal,vision:true},null,{}),undefined);
});

test('no compatible scope never injects an out-of-scope model',async () => {
  const {ctx, run, requests} = setup();
  ctx.scopedModels = [{model:models[0],thinkingLevel:'low'}];
  assert.equal((await run('plan','数据库迁移')).status,'no-candidates');
  assert.equal(requests.length,0);
});
