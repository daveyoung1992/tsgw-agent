import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REVIEW_WORKFLOW, reviewBarrier, reviewPatch, reviewSchema } from '../src/core/goal-review.js';
import { prompt, summary } from '../src/core/goal-v3-policy.js';
import { parse, readBranch, reviseV3, V3 } from '../src/core/goal-v3-state.js';

const now = 1_800_000_000_000;
const start = (workflow = REVIEW_WORKFLOW) => ({ ...reviseV3(null, parse('审核方案'), now), workflow });
const hash = (contents) => createHash('sha256').update(contents).digest('hex');
const textReview = (version, findings) => ({
  action: 'review', kind: 'text', target: '会话里的迁移方案', version, findings, evidence: '独立审核者已核对该版本的前提和回滚步骤',
});
const textRevision = (version) => ({
  action: 'revise', kind: 'text', target: '会话里的迁移方案', version, evidence: '补充回滚步骤和验收标准',
});
const apply = (goal, review, ctx, status = 'active') => ({ ...goal, ...reviewPatch(goal, { status, review }, ctx) });
const branch = (data) => [{ type: 'custom', customType: V3, data }];

function planFile(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'plan.md');
  return { cwd, path };
}

test('文件方案 3→1→0，逐次修订和独立复审，只有当前零发现版本可以完成', (t) => {
  const { cwd, path } = planFile(t);
  const ctx = { cwd };
  const v1 = '# 迁移方案\n初版\n';
  const v2 = '# 迁移方案\n修订回滚和权限\n';
  const v3 = '# 迁移方案\n修订验收条件\n';
  const review = (contents, findings) => ({
    action: 'review', kind: 'file', target: 'plan.md', version: hash(contents), findings,
    evidence: `独立审核会话 reviewer-${findings}，有效发现 ${findings} 项`,
  });
  const revise = (contents) => ({
    action: 'revise', kind: 'file', target: path, version: hash(contents), evidence: '根据审核发现修订方案',
  });
  let g = start();
  assert.match(reviewBarrier(g, ctx), /缺少/);
  writeFileSync(path, v1);
  g = apply(g, review(v1, 3), ctx);
  assert.equal(g.planReview.target, path);
  assert.equal(g.review, null);
  assert.match(reviewBarrier(g, ctx), /3 项有效发现/);
  assert.throws(() => apply(g, review(v1, 0), ctx), /新版本/);

  writeFileSync(path, v2);
  assert.throws(() => apply(g, review(v2, 1), ctx), /先记录修订/);
  assert.throws(() => apply(g, revise(v3), ctx), /SHA-256/);
  g = apply(g, revise(v2), ctx);
  assert.match(reviewBarrier(g, ctx), /复审/);
  assert.throws(() => apply(g, review(v1, 0), ctx), /版本/);
  g = apply(g, review(v2, 1), ctx);
  assert.match(reviewBarrier(g, ctx), /1 项有效发现/);

  writeFileSync(path, v3);
  g = apply(g, revise(v3), ctx);
  assert.match(reviewBarrier(g, ctx), /复审/);
  g = apply(g, review(v3, 0), ctx);
  assert.equal(reviewBarrier(g, ctx), '');
  assert.deepEqual(g.planReview.history.map((event) => [event.action, event.findings]), [
    ['review', 3], ['revise', undefined], ['review', 1], ['revise', undefined], ['review', 0],
  ]);
  assert.match(summary(g), /有效发现 0 项/);
  assert.match(prompt(g), /new independent read-only reviewer/);
  assert.equal(readBranch(branch(g)).selected, g);

  writeFileSync(path, v3 + '未审核的变更\n');
  assert.match(reviewBarrier(g, ctx), /SHA-256/);
  rmSync(path);
  assert.match(reviewBarrier(g, ctx), /无法读取/);
});

test('有效发现和待复审状态可以阻塞，暂停恢复保留审核历史，替换目标清除历史', () => {
  let g = apply(start(), textReview('v1', 3), undefined, 'blocked');
  g = { ...g, status: 'blocked', reason: '等待选择迁移策略' };
  assert.match(reviewBarrier(g), /3 项有效发现/);
  assert.equal(readBranch(branch(g)).selected, g);
  const resumed = reviseV3(g, parse('resume'), now + 1);
  assert.deepEqual(resumed.planReview, g.planReview);
  const revised = apply(resumed, textRevision('v2'));
  const paused = reviseV3(revised, parse('pause'), now + 2);
  const next = reviseV3(paused, parse('resume'), now + 3);
  assert.deepEqual(next.planReview, revised.planReview);
  assert.match(reviewBarrier(next), /复审/);
  const done = apply(next, textReview('v2', 0));
  assert.equal(reviewBarrier(done), '');
  const replaced = reviseV3(done, parse('update 新目标'), now + 4);
  assert.equal(replaced.planReview, null);
  assert.equal(replaced.workflow, undefined);
  assert.equal(reviseV3(done, parse('clear'), now + 5).planReview, null);
});

test('非方案审核及历史 toolkit-review 目标沿用原有边界', () => {
  const old = start('toolkit-review');
  assert.deepEqual(reviewPatch(old, {}), {});
  assert.throws(() => apply(old, textReview('v1', 0)), /仅方案/);
  assert.equal(reviewBarrier(old), '');
  const resumed = reviseV3(reviseV3(old, parse('pause'), now), parse('resume'), now + 1);
  assert.equal(resumed.workflow, 'toolkit-review');
  assert.equal(reviewBarrier(resumed), '');
  const manual = { ...start(), review: { candidate: { result: '报告', evidence: '依据' }, version: 'manual-version' } };
  const next = apply(manual, textReview('v1', 0));
  assert.deepEqual(next.review, manual.review);
  assert.equal(reviewBarrier(next), '');
});

test('审核参数须绑定目标版本和有效发现数，校验失败不修改旧记录', () => {
  assert.equal(reviewSchema.type, 'object');
  assert.equal(reviewSchema.additionalProperties, false);
  const g = start();
  assert.deepEqual(reviewPatch(g, { status: 'active' }), {});
  for (const invalid of [
    null, [], false, {}, textRevision('v1'),
    { ...textReview('v1', 0), action: 'complete' },
    { ...textReview('v1', 0), kind: 'other' },
    { ...textReview('v1', 0), version: ' ' },
    { ...textReview('v1', 0), target: '' },
    { ...textReview('v1', 0), evidence: '\t' },
    { ...textReview('v1', 0), extra: true },
    ...[-1, 1.5, '0', undefined, NaN, Infinity].map((findings) => textReview('v1', findings)),
  ]) assert.throws(() => apply(g, invalid));
  assert.equal(g.planReview, undefined);
  const baseline = apply(g, textReview('v1', 3));
  const persisted = structuredClone(baseline);
  for (const invalid of [
    textRevision('v1'),
    textReview('v2', 0),
    textReview('v1', 1),
    { ...textRevision('v2'), findings: 0 },
    { ...textRevision('v2'), target: '另一份方案' },
    { ...textRevision('v2'), kind: 'file', version: hash('v2') },
  ]) assert.throws(() => apply(baseline, invalid));
  assert.deepEqual(baseline, persisted);
  assert.throws(() => apply({ ...baseline, status: 'paused' }, textRevision('v2')), /运行中/);
});

test('重新修订已通过的方案会撤销完成资格，新增发现也会重开审核', () => {
  let g = apply(start(), textReview('v1', 0));
  assert.equal(reviewBarrier(g), '');
  g = apply(g, textReview('v1', 1));
  assert.match(reviewBarrier(g), /1 项有效发现/);
  g = apply(g, textRevision('v2'));
  g = apply(g, textReview('v2', 0));
  assert.equal(reviewBarrier(g), '');
  g = apply(g, textRevision('v3'));
  assert.match(reviewBarrier(g), /复审/);
});

test('审核文件必须是可读取的普通文件，哈希读取有限额', (t) => {
  const { cwd, path } = planFile(t);
  const g = start();
  const event = { action: 'review', kind: 'file', target: path, version: hash(''), findings: 0, evidence: '检查文件' };
  assert.throws(() => apply(g, event, { cwd }), /无法读取/);
  assert.throws(() => apply(g, { ...event, target: cwd }, { cwd }), /普通文件/);
  writeFileSync(path, '');
  assert.throws(() => apply(g, { ...event, target: 'plan.md' }), /工作目录/);
  assert.throws(() => apply(g, { ...event, version: 'v1' }, { cwd }), /版本/);
  const reviewed = apply(g, event, { cwd });
  assert.equal(reviewBarrier(reviewed), '');
  truncateSync(path, 16 * 1024 * 1024 + 1);
  assert.throws(() => apply(g, event, { cwd }), /16 MiB/);
  assert.match(reviewBarrier(reviewed), /16 MiB/);
});

test('持久化审核日志校验内容版本及完整状态，旧完成记录仍可读取', () => {
  const baseline = apply(start(), textReview('v1', 3));
  const complete = (g) => ({ ...g, status: 'complete', event: 'completed', result: '方案报告', evidence: '复审证据' });
  assert.throws(() => readBranch(branch(complete(baseline))), /零发现/);
  const revised = apply(baseline, textRevision('v2'));
  assert.throws(() => readBranch(branch(complete(revised))), /零发现/);
  const done = complete(apply(revised, textReview('v2', 0)));
  assert.equal(readBranch(branch(done)).selected, done);
  const legacy = complete(start());
  assert.equal(readBranch(branch(legacy)).selected, legacy);
  for (const planReview of [
    {},
    { ...done.planReview, contentRevision: done.contentRevision + 1 },
    { ...done.planReview, history: [] },
    { ...done.planReview, history: [done.planReview.history[1]] },
    { ...done.planReview, history: [done.planReview.history[0], { ...done.planReview.history[0], findings: 0 }] },
  ]) assert.throws(() => readBranch(branch({ ...done, planReview })));
});
