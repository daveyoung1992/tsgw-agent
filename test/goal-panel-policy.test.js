import test from 'node:test';
import assert from 'node:assert/strict';
import { goalView, itemSchema, tokenPatch, trackTime, updateItems } from '../src/core/goal-panel.js';
import { assess } from '../src/core/goal-v3-evidence.js';
import { meter, prompt, summary } from '../src/core/goal-v3-policy.js';
import { parse, readBranch, reviseV3, V3 } from '../src/core/goal-v3-state.js';

const start = () => reviseV3(null, parse('核对数据与报告'), 100);
const reload = (data) => readBranch([{ type: 'custom', customType: V3, data }]).v3;
const first = Object.freeze({ id: 'data', title: '核对数据', done: true, evidence: '原始两表逐行一致' });
const second = Object.freeze({ id: 'report', title: '复核报告', done: false });
const planned = () => ({ ...start(), items: [first, second] });
const candidate = { result: '报告已交付', evidence: '两项已核对' };

test('optional JSON Schema describes full snapshots with mandatory stable identities', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(itemSchema)), itemSchema);
  assert.equal(itemSchema.type, 'array');
  assert.deepEqual(itemSchema.items.required, ['id', 'title', 'done']);
  assert.equal(itemSchema.items.additionalProperties, false);
  const g = Object.freeze(planned());
  assert.deepEqual(updateItems(g, { progress: '等待结果' }), {});
  for (const items of [[], [first], [second], [first, first], [first, { ...second, title: '跳过复核' }]])
    assert.throws(() => updateItems(g, { items }), /清单/);
  const input = [{ ...second, done: true, evidence: '  报告与数据一致  ' }, first, { ...second, id: 'new' }];
  const patch = updateItems(g, { items: input });
  assert.equal(patch.items[0].evidence, '报告与数据一致');
  assert.notEqual(patch.items[0], input[0]);
  assert.deepEqual(g.items, [first, second]);
  assert.deepEqual(updateItems({ ...g, ...patch }, { items: [first, second, input[2]] }).items[1], second);
});

test('invalid or unsubstantiated items cannot enter snapshots or bypass assessment', () => {
  for (const items of [
    null,
    {},
    Array(1),
    [first, first],
    Array.from({ length: itemSchema.maxItems + 1 }, (_, index) => ({ ...first, id: String(index) })),
    ...[
      { id: ' bad' },
      { id: '' },
      { id: 'x'.repeat(65) },
      { title: ' ' },
      { title: 'x'.repeat(241) },
      { done: 'true' },
      { done: undefined },
      { evidence: undefined },
      { evidence: '  ' },
      { evidence: 'x'.repeat(1201) },
      { percent: 100 },
      { required: false },
    ].map((fields) => [{ ...first, ...fields }]),
  ]) {
    const g = { ...start(), items };
    assert.throws(() => updateItems(start(), { items }));
    assert.throws(() => reload(g));
    assert.equal(assess(g, candidate).ok, false);
  }
  assert.throws(() => reload({ ...planned(), ...candidate, status: 'complete' }), /清单/);
});

test('all items gate self, manual and trusted checks without replacing host verification', () => {
  const g = planned();
  const tool = { id: first.id, kind: 'tool', label: '核对可信回执' };
  const manual = { id: 'owner', kind: 'manual', label: '人工复核' };
  const verified = { passed: [first.id], version: 'v1' };
  assert.equal(assess(start(), candidate).ok, true);
  for (const checks of [[], [tool], [manual], [tool, manual]]) {
    const verdict = assess({ ...g, checks }, { ...candidate, items: [] }, verified);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.manual, false);
    assert.match(verdict.reason, /report/);
  }
  const ready = {
    ...g,
    ...updateItems(g, { items: [first, { ...second, done: true, evidence: '报告逐项一致' }] }),
  };
  assert.equal(assess(ready, candidate).source, 'self');
  assert.equal(assess({ ...ready, checks: [tool] }, candidate).ok, false);
  assert.equal(assess({ ...ready, checks: [tool] }, candidate, verified).ok, true);
  assert.equal(assess({ ...ready, checks: [tool, manual] }, candidate, verified).manual, true);
});

test('projection exposes only requested fields and derives percentages from evidenced items', () => {
  assert.equal(goalView(null, 120), null);
  assert.equal(goalView({ ...start(), schema: 2 }, 120), null);
  assert.equal(goalView({ ...start(), status: 'cleared' }, 120), null);
  assert.equal(goalView({ ...start(), progress: '90%' }, 120).percent, null);
  const g = {
    ...planned(),
    revision: 20,
    progress: '90%',
    activeSince: 100,
    elapsedMs: 3,
    receipts: ['private'],
  };
  assert.deepEqual(goalView(g, 120, 2), {
    id: g.id,
    revision: 1,
    objective: g.objective,
    status: 'active',
    reason: '',
    progress: '90%',
    result: '',
    elapsedMs: 23,
    children: 2,
    inputTokens: null,
    outputTokens: null,
    percent: 50,
    items: [
      { id: first.id, title: first.title, done: true, percent: 100 },
      { ...second, percent: null },
    ],
  });
  assert.equal(goalView({ ...g, items: [{ ...first, evidence: ' ' }] }, 120).percent, 0);
  assert.equal(goalView({ ...g, items: [first] }, 120).percent, 100);
  assert.match(summary(g), /\[ \] report/);
  assert.match(prompt(g), /main agent.*subagent/i);
  assert.match(prompt(g), /multi-step.*items/);
  assert.deepEqual(JSON.parse(prompt(g).split('\n').at(-1)).items, g.items);
});

test('delegation still needs the main agent after the last checklist acceptance', () => {
  const g = { ...start(), items: [first], needsIntegration: true };
  assert.equal(assess(g, candidate).ok, false);
  assert.throws(() => reload({ ...g, ...candidate, status: 'complete' }), /清单/);
  assert.match(prompt(g), /"needsIntegration":true/);
  assert.equal(reviseV3(g, parse('pause'), 120).needsIntegration, true);
  assert.equal(reviseV3(g, parse('update 新目标'), 120).needsIntegration, false);
});

test('only an objective change clears the checklist and it preserves cumulative resources', () => {
  const g = { ...planned(), elapsedMs: 25, used: 7, inputTokens: 5, outputTokens: 2 };
  const paused = reviseV3(g, parse('pause'), 125);
  const resumed = reviseV3(reload(paused), parse('resume'), 150);
  assert.deepEqual(resumed.items, g.items);
  const revised = reviseV3(resumed, parse('update 新目标'), 170);
  assert.deepEqual(revised.items, []);
  assert.equal(revised.contentRevision, 2);
  assert.equal(goalView(reload(revised), 200).percent, null);
  assert.deepEqual([revised.elapsedMs, revised.inputTokens, revised.outputTokens], [25, 5, 2]);
  assert.equal(assess(revised, candidate).ok, true);
});

test('time samples never double count views, pauses, clock rollback or detached sessions', () => {
  assert.equal(goalView(start(), 9000).elapsedMs, 0);
  let g = { ...start(), ...trackTime(null, { status: 'active' }, 100) };
  const transition = (status, now) => {
    const next = { ...g, event: status, status, updatedAt: now };
    g = { ...next, ...trackTime(g, next, now) };
  };
  assert.equal(goalView(g, 115).elapsedMs, 15);
  assert.equal(goalView(g, 120).elapsedMs, 20);
  transition('active', 130);
  transition('active', 90);
  assert.equal(goalView(g, 110).elapsedMs, 30);
  transition('paused', 145);
  assert.equal(goalView(g, 980).elapsedMs, 45);
  transition('active', 1000);
  transition('blocked', 1020);
  assert.equal(goalView(g, 1300).elapsedMs, 65);
  transition('active', 2000);
  assert.equal(trackTime({ ...g, activeSince: null }, { status: 'paused' }, 9000).elapsedMs, 65);
  transition('complete', 2015);
  assert.equal(goalView(g, 5000).elapsedMs, 80);
  assert.throws(() => reload({ ...start(), elapsedMs: -1 }));
});

test('meter counts SDK cache input once, prefers raw Responses counts and preserves gaps', () => {
  const step = (g, usage, raw, stopReason) => reload({ ...g, ...meter(g, { usage, stopReason }, raw, 110) });
  const sdk = { input: 10, cacheRead: 30, cacheWrite: 5, output: 3, totalTokens: 48 };
  assert.deepEqual(tokenPatch(start(), sdk), { inputTokens: 45, outputTokens: 3 });
  const a = step(start(), sdk);
  const b = step(a, sdk, { input_tokens: 12, output_tokens: 4, total_tokens: 16 });
  assert.deepEqual([b.inputTokens, b.outputTokens, b.used], [57, 7, 64]);
  const cancelled = step(b, {}, undefined, 'aborted');
  assert.deepEqual([cancelled.inputTokens, cancelled.outputTokens], [57, 7]);
  for (const partial of [
    step(b, { totalTokens: 9 }),
    step(b, { ...sdk, totalTokens: 10 }),
    { ...start(), used: 3 },
  ]) {
    const view = goalView(step(partial, sdk), 200);
    assert.deepEqual([view.inputTokens, view.outputTokens], [null, null]);
  }
  assert.deepEqual(tokenPatch(start(), { input: 5, output: 0 }), { inputTokens: 5, outputTokens: 0 });
  assert.throws(() => reload({ ...b, inputTokens: 56 }));
});
