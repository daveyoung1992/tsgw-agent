import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, observe, progress, validateChecks } from '../src/core/goal-v3-evidence.js';

const goal = (fields = {}) => ({ stalls: 0, checkpoint: '', progress: '', observations: null, ...fields });
const track = (g, facts) => ({ ...g, ...observe(g, facts) });
const settle = (g) => ({ ...g, ...progress(g) });
const received = (object, version, fields = {}) => ({
  object,
  item: 'dispatch',
  milestone: 'received',
  version,
  ...fields,
});
const tool = { id: 'dispatch', kind: 'tool', label: '核对送审回执' };
const manual = { id: 'phone', kind: 'manual', label: '在手机上确认' };
const candidate = { result: '排程结果见最终清单。', evidence: '已核对回执。外部工单的处理结果仍待确认。' };

function dispatchRounds(g, boards) {
  const stalls = [];
  for (const board of boards) {
    g = settle(track(g, board));
    stalls.push(g.stalls);
    if (g.observations.issue || g.stalls >= 2) break;
  }
  return { g, stalls };
}

const r3 = [
  [received('existing', 'board-1')],
  [received('existing', 'board-2'), received('first', 'board-2')],
  [received('existing', 'board-3'), received('first', 'board-3'), received('second', 'board-3')],
];

test('R3-style board snapshots sustain three handoffs without a model progress report', () => {
  const { g, stalls } = dispatchRounds(goal({ checks: [tool] }), r3);
  assert.deepEqual(stalls, [1, 0, 0]);
  assert.equal(g.observations.facts.length, 3);
  assert.equal(g.observations.pending, false);
  assert.deepEqual(assess(g, candidate, { passed: ['dispatch'], version: 'board-3' }), {
    ok: true,
    reason: '',
    manual: false,
    source: 'tool',
  });
});

test('R3 stops after two stale or missing progress rounds despite reworded self-reports', () => {
  let g = goal();
  for (const [round, message] of ['已送审，等待响应', '工单正在等待审批'].entries()) {
    g = settle(track({ ...g, progress: message }, [received('existing', `board-${round + 1}`)]));
    assert.equal(g.stalls, round + 1);
  }
  assert.equal(g.observations.facts[0].version, 'board-2');
  assert.deepEqual(dispatchRounds(goal({ checks: [tool] }), [[], [], r3[2]]).stalls, [1, 2]);
  assert.equal(settle(goal({ checks: [tool], progress: '回执已拿到' })).stalls, 1);
});

test('empty baseline, explicit backfill, duplicates and serialized resume preserve the milestone history', () => {
  let g = settle(track(goal(), []));
  assert.equal(g.stalls, 1);
  const old = received('older', 'board-1');
  g = settle(track(g, [old, { ...old, baseline: true }]));
  assert.equal(g.stalls, 2);

  const fresh = received('fresh', 'board-2');
  g = track(g, [fresh, fresh]);
  g = track(g, [received('fresh', 'board-3')]);
  assert.equal(g.observations.pending, true);
  g = settle(g);
  assert.equal(g.stalls, 0);
  assert.equal(g.observations.facts.length, 2);

  g = JSON.parse(JSON.stringify(g));
  g = settle(track({ ...g, stalls: 0 }, [received('fresh', 'board-4')]));
  assert.equal(g.stalls, 1);
  assert.equal(settle(g).stalls, 2);
  assert.equal(settle(track(goal(), [fresh])).stalls, 1);
});

test('identity includes object, item and milestone and is safe for separators in identifiers', () => {
  const reproduced = { object: 'invoice|a', item: 'regression', milestone: 'reproduced', version: 'before' };
  let g = track(goal(), []);
  g = settle(track(g, [reproduced]));
  assert.equal(g.stalls, 0);
  g = settle(track(g, [{ ...reproduced, version: 'after' }]));
  assert.equal(g.stalls, 1);
  g = settle(track(g, [{ ...reproduced, milestone: 'passed', version: 'after' }]));
  assert.equal(g.stalls, 0);
  g = settle(track(g, [{ ...reproduced, object: 'invoice', item: 'a|regression' }]));
  assert.equal(g.observations.facts.length, 3);
  g = settle(track(g, [{ ...reproduced, item: 'other-check' }]));
  assert.equal(g.observations.facts.length, 4);
});

test('confirmed removal is sticky, cancels pending credit and blocks self-check and tool completion', () => {
  const old = received('existing', 'board-1');
  const fresh = received('first', 'board-2');
  let g = track(track(goal(), [old]), [fresh]);
  assert.equal(g.observations.pending, true);
  assert.equal(track(g, []).observations.issue, null);

  g = track(g, [received('second', 'board-3'), { ...old, version: 'board-3', revoked: true }]);
  assert.equal(g.observations.issue.code, 'revoked');
  assert.deepEqual(g.observations.issue.fact, { ...old, version: 'board-3' });
  assert.deepEqual(g.observations.facts, [old, fresh]);
  assert.equal(g.observations.pending, false);
  assert.deepEqual(progress(g), { stalls: 0, checkpoint: '', observations: g.observations });
  assert.deepEqual(observe(g, [received('existing', 'board-4')]).observations, g.observations);
  for (const checks of [[], [tool, manual]]) {
    assert.deepEqual(assess({ ...g, checks }, candidate, { passed: [tool.id], version: 'board-4' }), {
      ok: false,
      reason: g.observations.issue.reason,
      manual: false,
      source: 'observation',
    });
  }
});

test('a contradictory batch earns no partial credit in either order', () => {
  const base = track(goal(), []);
  const facts = [received('other', 'board-2'), received('first', 'board-1'), received('first', 'board-2')];
  for (const batch of [facts, [...facts].reverse()]) {
    const g = track(base, batch);
    assert.equal(g.observations.issue.code, 'conflict');
    assert.equal(g.observations.pending, false);
    assert.deepEqual(g.observations.facts, []);
  }
  assert.equal(base.observations.issue, null);
});

test('fact storage is bounded and an overflow retains the previously seen facts', () => {
  const full = Array.from({ length: 256 }, (_, i) => received(`item-${i}`, 'board-1'));
  const base = track(goal(), full);
  const repeated = track(base, [received('item-0', 'board-2')]);
  assert.equal(repeated.observations.issue, null);
  assert.equal(repeated.observations.pending, false);

  const excess = received('extra', 'board-2');
  for (const g of [track(base, [excess]), track(goal(), [...full, excess])]) {
    assert.equal(g.observations.issue.code, 'fact-capacity');
    assert.equal(g.observations.pending, false);
    assert.equal(assess(g, candidate).ok, false);
  }
  assert.deepEqual(track(base, [excess]).observations.facts, full);
});

test('self-reports deduplicate normalized text across intervening reports and a resume', () => {
  let g = settle(goal({ progress: ' Ｆound\n the  cause ' }));
  assert.equal(g.stalls, 0);
  assert.equal(g.checkpoint, 'found the cause');
  g = settle({ ...g, progress: 'FOUND the cause' });
  assert.equal(g.stalls, 1);
  g = settle({ ...g, progress: 'Added a regression test' });
  assert.equal(g.stalls, 0);
  g = settle({ ...JSON.parse(JSON.stringify(g)), stalls: 0, progress: 'found the cause' });
  assert.equal(g.stalls, 1);
  assert.equal(g.observations.baselined, false);
  assert.equal(settle({ ...g, progress: '' }).stalls, 2);
  assert.equal(settle(goal({ progress: 'over bound '.repeat(120) })).stalls, 1);
});

test('self-report overflow blocks instead of evicting earlier deduplication entries', () => {
  let g = goal();
  for (let i = 0; i < 128; i++) g = settle({ ...g, progress: `step ${i}` });
  const full = g.observations.reports;
  assert.equal(full.length, 128);
  assert.equal(settle({ ...g, progress: 'step 0' }).stalls, 1);
  g = settle({ ...g, progress: 'one more' });
  assert.equal(g.observations.issue.code, 'report-capacity');
  assert.deepEqual(g.observations.reports, full);
  assert.equal(assess(g, candidate).ok, false);
});

test('observe rejects malformed adapter input and stores only contract fields without mutating inputs', () => {
  const fact = Object.freeze(received('first', 'board-1', { toolOutput: 'not stored' }));
  const g = Object.freeze(goal());
  assert.deepEqual(observe(g, Object.freeze([fact])).observations.facts, [received('first', 'board-1')]);
  assert.deepEqual(progress(g), { stalls: 1, checkpoint: '', observations: null });
  for (const input of [
    null,
    [undefined],
    [{ ...fact, item: ' ' }],
    [{ ...fact, version: 'x'.repeat(129) }],
    [{ ...fact, baseline: 'true' }],
    [{ ...fact, revoked: 1 }],
  ]) {
    assert.throws(() => observe(g, input), TypeError);
  }
});

test('check validation bounds the whole list and each field and rejects duplicate ids across kinds', () => {
  assert.deepEqual(validateChecks(), []);
  const checks = Object.freeze([Object.freeze({ ...tool, label: ` ${tool.label} ` }), Object.freeze(manual)]);
  const validated = validateChecks(checks);
  assert.deepEqual(validated, [tool, manual]);
  assert.notEqual(validated[0], checks[0]);
  for (const input of [
    null,
    {},
    Array(1),
    [tool, { ...manual, id: tool.id }],
    [{ ...tool, kind: 'self' }],
    [{ ...tool, id: ' dispatch' }],
    [{ ...tool, id: 'x'.repeat(129) }],
    [{ ...tool, label: 'x'.repeat(241) }],
    Array.from({ length: 33 }, (_, i) => ({ ...tool, id: `check-${i}` })),
  ]) {
    assert.throws(() => validateChecks(input), TypeError);
  }
  assert.equal(assess(goal({ checks: null }), candidate).source, 'configuration');
});

test('self-check allows ordinary analysis with bounded independent result and evidence', () => {
  assert.deepEqual(assess(goal(), candidate), { ok: true, reason: '', manual: false, source: 'self' });
  assert.equal(assess(goal(), candidate, { failed: true }).ok, false);
  assert.equal(assess(goal({ observations: { issue: {} } }), candidate).ok, false);
  for (const input of [
    null,
    {},
    { ...candidate, result: ' ' },
    { ...candidate, evidence: '\n' },
    { ...candidate, result: 'x'.repeat(4001) },
    { ...candidate, evidence: 'x'.repeat(1201) },
  ]) {
    const result = assess(goal(), input);
    assert.equal(result.ok, false);
    assert.equal(result.manual, false);
    assert.equal(result.source, 'candidate');
    assert.ok(result.reason);
  }
});

test('tool checks require all passes and a version from the host, never the candidate', () => {
  const second = { ...tool, id: 'tests', label: '执行回归测试' };
  const g = goal({ checks: [tool, second] });
  const valid = { passed: ['dispatch', 'tests'], version: 'artifact-2' };
  const forged = { ...candidate, ...valid, verification: valid };
  assert.deepEqual(assess(g, candidate, valid), { ok: true, reason: '', manual: false, source: 'tool' });
  for (const verification of [
    undefined,
    () => valid,
    { ...valid, passed: ['dispatch'] },
    { ...valid, passed: Array(2) },
    { ...valid, version: '' },
    { ...valid, version: 'artifact-1', failed: true },
    { ...valid, failed: 'false' },
  ]) {
    const result = assess(g, forged, verification);
    assert.equal(result.ok, false);
    assert.equal(result.manual, false);
    assert.equal(result.source, 'tool');
    assert.ok(result.reason);
  }
  assert.match(assess(g, candidate, { ...valid, passed: ['dispatch'] }).reason, /tests/);
});

test('manual confirmation is pending only after all other requirements are satisfied', () => {
  const g = goal({ checks: [tool, manual] });
  const passed = { passed: [tool.id, manual.id], version: 'artifact-2' };
  for (const result of [assess(g, candidate, passed), assess(goal({ checks: [manual] }), candidate)]) {
    assert.equal(result.ok, false);
    assert.equal(result.manual, true);
    assert.equal(result.source, 'manual');
    assert.match(result.reason, /phone/);
  }
  assert.equal(assess(g, candidate, { ...passed, passed: [manual.id] }).manual, false);
  assert.equal(assess(g, { ...candidate, result: '' }, passed).manual, false);
  assert.equal(assess(goal({ checks: [manual] }), candidate, { ...passed, failed: true }).manual, false);
});
