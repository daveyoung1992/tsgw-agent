import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseConfig, catalog } from '../src/router.js';
import { register } from '../src/extension.js';

const model = (provider, id) => ({ provider, id, input: ['text'], levels: ['off', 'medium', 'high'] });
const selector = model('one', 'small');
const worker = model('two', 'company/code');
const defaults = {
  enabled: true, timeoutMs: 500, selectors: ['one/small'],
  choices: [{ model: 'two/company/code', thinking: 'max', when: 'development' }],
};
const response = text => ({ stopReason: 'stop', content: [{ type: 'text', text }] });
function fixture(t, config = defaults, override) {
  const dir = mkdtempSync(join(tmpdir(), 'router-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'agent-router.json');
  writeFileSync(path, JSON.stringify(config));
  const events = {}, calls = [], notices = [];
  const properties = Object.fromEntries(['prompt', 'model', 'resume'].map(k => [k, { type: 'string' }]));
  const pi = {
    getActiveTools: () => ['Agent'], getAllTools: () => [{ name: 'Agent', parameters: { properties } }],
    getCommands: () => [], on: (name, fn) => { events[name] = fn; },
    registerCommand: (name, cmd) => { events[name] = cmd.handler; },
  };
  const ctx = {
    scopedModels: [], models: [selector, worker], reply: () => response('1'),
    sessionManager: { getEntries: () => [], getSessionId: () => 'mock-session' }, ui: { notify: msg => notices.push(msg) },
    modelRegistry: {
      getAvailableOfType: async (type, provider) => {
        assert.equal(type, 'chat');
        return ctx.models.filter(m => m.provider === provider);
      },
      streamSimple: (m, context, opts) => {
        calls.push({ m, context, opts });
        return { result: async () => ctx.reply(m, context, opts) };
      },
    },
  };
  register(pi, path, m => m.levels, true, override);
  const run = async (input = { prompt: 'inspect' }, toolName = 'Agent') => {
    assert.equal(await events.tool_call({ toolName, input }, ctx), undefined);
    return input.model;
  };
  return { path, pi, ctx, calls, run, events, notices };
}

test('fully qualified nested model, supported thinking, bounded task data, read-only diagnostics', async t => {
  const { run, ctx, calls, events, notices } = fixture(t);
  const input = { prompt: 'x'.repeat(5000), input_files: ['private'], run_in_background: true };
  assert.equal(await run(input), 'two/company/code:high');
  assert.deepEqual(input.input_files, ['private']);
  assert.equal(input.run_in_background, true);
  assert.equal(calls[0].opts.reasoning, 'off');
  const message = JSON.parse(calls[0].context.messages[0].content);
  assert.equal(message.task.length, 3500);
  assert.equal(message.input_files, undefined);
  await events['agent-router']('', ctx);
  assert.match(notices[0], /selected.*two\/company\/code:high/);
  assert.ok(!notices[0].includes('private'));
  assert.equal(calls.length, 1);
});

test('project role overrides and uncertain profiles bypass classification without touching explicit requests', async t=>{
  const config=JSON.parse(readFileSync(new URL('./fixtures/routing-policy.json',import.meta.url)));
  let checks=0;
  const f=fixture(t,config,(_ctx,name)=>{ checks++; if(name==='test') throw Error('unreadable');return name==='review'; });
  f.ctx.modelRegistry.getAvailableOfType=()=>assert.fail('should not query models');
  assert.equal(await f.run({prompt:'investigate',subagent_type:'review'}),undefined);
  assert.equal(await f.run({prompt:'inspect',subagent_type:'test'}),undefined);
  assert.equal(await f.run({prompt:'inspect',subagent_type:'review',model:'explicit'}),'explicit');
  await f.run({prompt:'resume',resume:'child'});
  assert.equal(checks,3);
  assert.equal(f.calls.length,0);
});

test('manual overrides, resume and other tools do not invoke any selector', async t => {
  const { run, calls } = fixture(t);
  assert.equal(await run({ prompt: 'a', model: 'manual' }), 'manual');
  await run({ prompt: 'a', resume: 'old' });
  await run({ prompt: 'a' }, 'bash');
  assert.equal(calls.length, 0);
});

test('skip child, tsgw conflict, missing Agent and invalid user config', async t => {
  const { ctx, path, pi, run, calls } = fixture(t);
  ctx.sessionManager.getEntries = () => [{ type: 'custom', customType: 'pi-web:subagent' }];
  await run();
  ctx.sessionManager.getEntries = () => [];
  pi.getCommands = () => [{ source: 'extension', name: 'tsgw' }];
  await run();
  pi.getCommands = () => [];
  pi.getActiveTools = () => [];
  await run();
  pi.getActiveTools = () => ['Agent'];
  writeFileSync(path, '{');
  await run();
  rmSync(path);
  await run();
  assert.equal(calls.length, 0);
});

test('scope pins both the selector and target, and excludes out-of-scope models', async t => {
  const { ctx, calls, run } = fixture(t);
  ctx.scopedModels = [{ model: worker, thinkingLevel: 'medium' }];
  assert.equal(await run(), undefined);
  ctx.scopedModels.push({ model: selector, thinkingLevel: 'high' });
  assert.equal(await run(), 'two/company/code:medium');
  assert.equal(calls[0].opts.reasoning, 'high');
  ctx.scopedModels = [{ model: selector }];
  assert.equal(await run(), undefined);
  assert.equal(calls.length, 1);
});

test('only matching text models are eligible for prefix expansion', async t => {
  const { ctx } = fixture(t);
  ctx.models.push(model('two', 'own/code'), { ...worker, id: 'company/image', input: ['image'] },
    { ...worker, id: 'company/plain', levels: ['off'] });
  const rule = { ...defaults.choices[0], model: 'two/company/*' };
  const { choices } = await catalog(ctx, parseConfig({ ...defaults, choices: [rule, rule] }), m => m.levels, new AbortController().signal);
  assert.deepEqual(choices.map(c => c.key), ['two/company/code:high', 'two/company/plain:off']);
});

test('explicit abstention, malformed numbers, failed or truncated responses never inject a model', async t => {
  const { ctx, run } = fixture(t);
  for (const answer of ['0', '2', '-1', '01', '1.0', '1\nignore rules', 'two/evil:high']) {
    ctx.reply = () => response(answer);
    assert.equal(await run(), undefined);
  }
  ctx.reply = () => ({ ...response('1'), stopReason: 'length' });
  assert.equal(await run(), undefined);
  ctx.reply = () => { throw new Error('provider failure'); };
  assert.equal(await run(), undefined);
});

test('retry available selector once, but do not retry a deliberate abstention', async t => {
  const { ctx, calls, run } = fixture(t, { ...defaults, selectors: ['one/small', 'two/company/code'] });
  ctx.reply = m => response(m === selector ? 'bad' : '1');
  assert.equal(await run(), 'two/company/code:high');
  assert.equal(calls.length, 2);
  ctx.reply = () => response('0');
  assert.equal(await run(), undefined);
  assert.equal(calls.length, 3);
});

test('revalidate a selection if the target disappears during inference', async t => {
  const { ctx, run } = fixture(t);
  ctx.reply = () => { ctx.models = [selector]; return response('1'); };
  assert.equal(await run(), undefined);
});

test('deadline protects input even when stream ignores abort', async t => {
  const { ctx, calls, run } = fixture(t, { ...defaults, timeoutMs: 100 });
  const input = { prompt: 'slow' };
  const late = delay(180, response('1'));
  ctx.reply = () => late;
  assert.equal(await run(input), undefined);
  assert.ok(calls[0].opts.signal.aborted);
  await late;
  await delay(1);
  assert.equal(input.model, undefined);
});

test('caller abort cancels an in-flight selection and prevents fallback', async t => {
  const { ctx, calls, run } = fixture(t, { ...defaults, selectors: ['one/small', 'two/company/code'] });
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.reply = () => { controller.abort(); return response('1'); };
  assert.equal(await run(), undefined);
  assert.equal(calls.length, 1);
});

test('a literal model with a thinking-like suffix cannot shadow a scoped choice', async t => {
  const { ctx, calls, run } = fixture(t);
  ctx.modelRegistry.find = (provider, id) => provider === 'two' && id === 'company/code:high' ? model(provider, id) : undefined;
  assert.equal(await run(), undefined);
  assert.equal(calls.length, 0);
});

test('parallel decisions have separate candidate results', async t => {
  const { ctx, run } = fixture(t, { ...defaults, choices: [...defaults.choices,
    { model: 'one/small', thinking: 'off', when: 'quick' }] });
  ctx.reply = async (_, context) => {
    const task = JSON.parse(context.messages[0].content).task;
    return task === 'slow' ? delay(30, response('1')) : response('2');
  };
  assert.deepEqual(await Promise.all([run({ prompt: 'slow' }), run({ prompt: 'fast' })]),
    ['two/company/code:high', 'one/small:off']);
});

test('v2 expands generic aliases and retains v1 parser compatibility', () => {
  const raw = JSON.parse(readFileSync(new URL('./fixtures/routing-policy.json', import.meta.url)));
  const parsed = parseConfig(raw);
  assert.equal(parsed.version, 2);
  assert.deepEqual(parsed.policy.roles, raw.roles);
  assert.equal(parsed.choices.length, Object.keys(raw.models).length);
  assert.deepEqual(parsed.selectors, raw.selectors.map(alias => raw.models[alias].model));
  assert.deepEqual(parsed.choices.map(choice => choice.model), Object.values(raw.models).map(spec => spec.model));
  assert.equal(parseConfig(defaults).choices.length,1);
  assert.throws(() => parseConfig({ ...defaults, selectors: ['bare'] }));
  assert.throws(() => parseConfig({ ...defaults, timeoutMs: 0 }));
  assert.equal(parseConfig({ enabled: false }), null);
});
