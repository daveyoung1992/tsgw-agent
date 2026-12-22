import test from 'node:test';
import assert from 'node:assert/strict';
import {
  account,
  budgetUsed,
  create,
  current,
  ENTRY,
  parseCommand,
  revise,
  startBudget,
} from '../src/core/goal-state.js';
const begin = (tokens, options = {}) =>
  startBudget(create('long chat', options), options, { getContextUsage: () => ({ tokens }) });
const response = (g, input, output, cacheRead = 0) =>
  account(g, { usage: { input, output, cacheRead, totalTokens: input + output + cacheRead } });

test('cold first read and warm re-reads of a long conversation count growth only by default', () => {
  const a = response(begin(281100), 281372, 145);
  assert.deepEqual([a.used, budgetUsed(a), a.requests, a.status], [281517, 145, 1, 'active']);
  const b = response(a, 300, 42, 281372);
  assert.deepEqual([b.used, budgetUsed(b), b.requests], [563231, 342, 2]);
  const c = response(b, 2500, 500); // compaction
  assert.equal(budgetUsed(c), 842);
  const d = response(c, 3800, 100);
  assert.equal(budgetUsed(d), 1742);
  const e = revise(revise(d, parseCommand('pause')), parseCommand('resume'));
  assert.equal(e.contextTokens, 0);
  assert.equal(e.workUsed, 1742);
  const f = response(e, 260000, 100);
  assert.equal(f.workUsed, 1842);
  assert.equal(response(f, 520000, 100).status, 'budget_limited');
});

test('zero-usage cancellation adds no response and previous debt remains counted', () => {
  const a = response(begin(281372, { budget: 250000 }), 281372, 145);
  assert.equal(a.status, 'budget_limited');
  assert.equal(account(a, { stopReason: 'aborted', usage: { totalTokens: 0 } }), a);
  assert.throws(() => revise(a, parseCommand('resume')));
  const old = create('old v1');
  assert.equal(response(old, 281372, 145).status, 'budget_limited');
  const partial = account(old, { stopReason: 'aborted', usage: { totalTokens: 39 } });
  assert.equal(partial.used, 39);
  assert.equal(partial.requests, 0);
  const d = response(begin(281372), 281372, 145);
  const paused = revise(d, parseCommand('pause'));
  assert.throws(() => revise(paused, parseCommand('resume --budget 250000')));
  assert.equal(budgetUsed(revise(paused, parseCommand('resume --budget 500000'))), 281517);
});

test('unknown baseline and missing split count conservatively, invalid snapshots fail closed', () => {
  const cold = response(begin(null), 281372, 145);
  assert.equal(budgetUsed(cold), 145);
  const partial = account(cold, { stopReason: 'aborted', usage: { totalTokens: 281717, output: 100 } });
  assert.equal(budgetUsed(response(partial, 281717, 50)), 395);
  assert.equal(budgetUsed(account(begin(281000), { usage: { totalTokens: 450 } })), 450);
  for (const broken of [{ workUsed: -1 }, { workUsed: 2 }, { contextTokens: NaN }, { budgetBasis: 'other' }])
    assert.throws(() =>
      current([{ type: 'custom', customType: ENTRY, data: { ...begin(1234), ...broken } }]),
    );
});
