import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY, create, current, parseCommand, report, revise } from '../src/core/goal-state.js';
import { V3, limitsOf, parse, readBranch, reviseV3 } from '../src/core/goal-v3-state.js';

const V2 = 'toolkit:goal:v2';
const now = 1_800_000_000_000;
const minute = 60_000;
const entry = (customType, data) => ({ type: 'custom', customType, data });
const start = (args = '核对报告') => reviseV3(null, parse(args), now);
const v2Goal = () => ({
  ...create('实验目标'),
  updatedAt: now,
  schema: 2,
  deadlineAt: now + minute,
  attempts: 0,
  cancelled: 0,
  limits: [],
});
const done = (g) => ({ ...g, status: 'complete', event: 'completed', result: '报告', evidence: '校验记录' });
const empty = { v1: null, v2: null, v3: null, conflict: false, selected: null };

test('普通命令与 v1 结构一致，选项只在正文前生效，保留分隔符后的字面内容', () => {
  for (const args of [
    '',
    '  ',
    'status',
    'history',
    'pause',
    'resume',
    'clear',
    'help',
    'start -- status',
    'UPDATE --budget=10 目标',
    'resume --turns 7 --rounds=3',
    '--budget 500 start',
    '普通正文 --persistent --deadline 2h',
    '-- --persistent --deadline 1h',
    'update -- --deadline 2h',
    'start --budget 5 -- --persistent',
    '-- confirm 001',
    'start clear --id abc',
  ])
    assert.deepEqual(parse(args), parseCommand(args), args);
});

test('时长支持混排选项、两种赋值和隐式启动，目标正文不再解析为动词', () => {
  assert.deepEqual(parse('START --budget 90 --turns=3 --deadline=2h --rounds 1 -- --deadline 1m\n  原文'), {
    action: 'start',
    durationMs: 120 * minute,
    options: { budget: 90, turns: 3, rounds: 1 },
    objective: '--deadline 1m\n  原文',
  });
  assert.deepEqual(parse('--deadline 1m pause'), {
    action: 'start',
    durationMs: minute,
    options: {},
    objective: 'pause',
  });
  assert.deepEqual(parse('Resume --turns 4 --deadline 24h'), {
    action: 'resume',
    durationMs: 1440 * minute,
    options: { turns: 4 },
  });
  assert.equal(parse('--deadline 1440m x --deadline 5m').objective, 'x --deadline 5m');
  assert.equal(parse('--deadline=1h -- --persistent').objective, '--persistent');
});

test('精确清除和人工确认分别解析 ID 与编号，不能用状态变更函数代签', () => {
  for (const args of ['clear --id g-01', 'CLEAR --id=g-01'])
    assert.deepEqual(parse(args), { action: 'clear', options: {}, id: 'g-01' });
  assert.deepEqual(parse('ConFirm 001A'), { action: 'confirm', options: {}, code: '001A' });
  const blocked = { ...start(), status: 'blocked', review: { artifact: 'build-23' } };
  assert.throws(() => reviseV3(blocked, parse('confirm 001A'), now));
  assert.throws(() => reviseV3(blocked, parse('clear --id other'), now));
  assert.equal(reviseV3(blocked, parse('clear --id ' + blocked.id), now).status, 'cleared');
});

test('拒绝非法、重复、错位和超限参数，包括已退出的实验选项', () => {
  for (const value of [
    '0m',
    '0h',
    '-1m',
    '1.5h',
    '+1m',
    '2',
    '1s',
    '1 h',
    '1h30m',
    '25h',
    '1441m',
    '9'.repeat(400) + 'h',
  ]) {
    assert.throws(() => parse(`--deadline ${value} x`), value);
    assert.throws(() => parse(`resume --deadline=${value}`), value);
  }
  for (const args of [
    '--persistent x',
    '--persistent --deadline 1h x',
    '--deadline 1h --persistent x',
    'resume --persistent',
    '--deadline 1h',
    'resume --deadline',
    'resume --deadline 1h --deadline 2h',
    'pause --deadline 2h',
    'update --deadline 2h x',
    'status --persistent',
    '--deadline 1m --typo x',
    '--rounds 101 x',
    '--budget 1 --deadline 1h --budget 2 x',
    '--deadline 2h --turns 0 x',
    '--deadline 2h ' + 'x'.repeat(4001),
    'resume --turns 1001',
    '--budget 10000001 x',
    'update',
    'start --',
    'resume extra',
    'clear x',
    'clear --id',
    'clear --id=',
    'clear --id a b',
    'clear --id a --id b',
    'clear --id --deadline',
    'resume --id abc',
    'confirm',
    'confirm --',
    'confirm a b',
    'confirm abc\nxyz',
    'confirm --id a',
  ])
    assert.throws(() => parse(args), args);
});

test('新目标默认无时限，不从系统时间推导隐含期限，旧读取器不可见', () => {
  assert.equal(V3, 'toolkit:goal:v3');
  const g = start();
  assert.deepEqual(g, {
    ...create('核对报告'),
    id: g.id,
    updatedAt: now,
    schema: 3,
    deadlineAt: null,
    attempts: 0,
    cancelled: 0,
    transportMeasured: false,
    limits: [],
    contentRevision: 1,
    result: '',
    observations: null,
    review: null,
    pendingActions: [],
    checks: [],
  });
  assert.equal(current([entry(V3, g)]), null);
  assert.deepEqual(limitsOf(g, 8.64e15), []);
  const paused = reviseV3(g, parse('pause'), now + 1);
  assert.equal(reviseV3(paused, parse('resume'), now + 1e12).deadlineAt, null);
  assert.equal(reviseV3(paused, parse('resume --deadline 1m'), now + 2).deadlineAt, now + 2 + minute);
});

test('绕过解析也不能注入状态、越过限额或使用非法时钟', () => {
  const g = start();
  for (const input of [null, undefined, 123, {}, []]) {
    assert.throws(() => parse(input));
    assert.throws(() => reviseV3(g, input, now));
  }
  for (const durationMs of [null, -1, 0, 1, 60001, 1441 * minute, Infinity, '60000'])
    assert.throws(() => reviseV3(null, { ...parse('任务'), durationMs }, now));
  for (const t of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER, 8.64e15])
    assert.throws(() => reviseV3(null, parse('--deadline 1h 任务'), t));
  for (const cmd of [
    { action: 'start', objective: '目标', persistent: true },
    { action: 'pause', options: { turns: 1 } },
    { action: 'update', objective: '目标', durationMs: minute },
    { action: 'update', objective: ' ' },
    { action: 'update', objective: '目标', options: { used: 0 } },
    { action: 'pause', id: g.id },
    { action: 'clear', id: '' },
    { action: 'pause', options: null },
    { action: 'status' },
  ])
    assert.throws(() => reviseV3(cmd.action === 'start' ? null : g, cmd, now));
  for (const options of [
    { rounds: 101 },
    { budget: 0 },
    { turns: 2.5 },
    { attempts: 0 },
    { deadlineAt: null },
  ]) {
    assert.throws(() => reviseV3(null, { ...parse('目标'), options }, now));
    assert.throws(() => reviseV3(g, { ...parse('update 新目标'), options }, now));
    assert.throws(() => reviseV3({ ...g, status: 'paused' }, { action: 'resume', options }, now));
  }
  assert.throws(() => reviseV3({ ...g, revision: Number.MAX_SAFE_INTEGER }, parse('pause'), now));
  assert.throws(() => limitsOf(g, NaN));
  assert.throws(() => limitsOf({ ...g, attempts: NaN }, now));
  assert.throws(() => limitsOf({ ...g, budget: '100' }, now));
});

test('workflow stays on manual resume, not on replacement of the objective', () => {
  const review = { ...start('复审方案'), workflow: 'plan-review-loop' };
  const paused = reviseV3(review, parse('pause'), now);
  assert.equal(reviseV3(paused, parse('resume'), now).workflow, review.workflow);
  assert.equal(reviseV3(paused, parse('update 新目标'), now).workflow, undefined);
});

test('update 仅重置内容相关状态，保留待核查动作、验收条件、扩展和累计消耗', () => {
  const g = Object.freeze({
    ...start('--deadline 2h 原目标'),
    status: 'blocked',
    attempts: 4,
    cancelled: 1,
    transportMeasured: true,
    used: 50,
    requests: 3,
    unknown: 1,
    continuations: 2,
    progress: '已核对',
    checkpoint: '旧检查',
    stalls: 1,
    reason: '等待确认',
    result: '旧报告',
    evidence: '旧证据',
    observations: { seen: ['417'] },
    review: { artifact: '417' },
    checks: [{ source: 'user' }],
    pendingActions: [{ id: 'write-1' }],
    extra: true,
  });
  const next = reviseV3(g, parse('update --budget 100 核对构建 418'), now + 10);
  assert.deepEqual(next, {
    ...g,
    revision: 2,
    contentRevision: 2,
    updatedAt: now + 10,
    event: 'updated',
    status: 'paused',
    objective: '核对构建 418',
    budget: 100,
    progress: '',
    checkpoint: '',
    reason: '',
    stalls: 0,
    observations: null,
    review: null,
    result: '',
    evidence: '',
  });
  assert.equal(reviseV3(next, parse('update 再次修改'), now + 11).contentRevision, 3);
  for (const cmd of ['clear', 'clear --id ' + g.id, 'resume'])
    assert.throws(() => reviseV3(next, parse(cmd), now + 12), /核查/);
  assert.deepEqual(reviseV3(g, parse('pause'), now).pendingActions, g.pendingActions);
});

test('暂停仍计时，恢复保留去重集合并重置连续停滞，过期及回拨不能隐式续期', () => {
  const g = { ...start('--deadline 1m 任务'), progress: '已查', stalls: 1, observations: { seen: ['A'] } };
  assert.throws(() => reviseV3(g, parse('resume'), now));
  const paused = reviseV3(g, parse('pause'), now + 1);
  const resumed = reviseV3(paused, parse('resume'), g.deadlineAt - 1);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.checkpoint, g.progress);
  assert.equal(resumed.stalls, 0);
  assert.deepEqual(resumed.observations, g.observations);
  assert.equal(resumed.deadlineAt, g.deadlineAt);
  assert.equal(resumed.contentRevision, 1);
  assert.throws(() => reviseV3(paused, parse('resume'), g.deadlineAt), /deadline/);
  const expired = reviseV3(g, parse('pause'), g.deadlineAt + 1);
  assert.deepEqual(expired.limits, ['deadline']);
  assert.equal(readBranch([entry(V3, expired)]).selected, expired);
  assert.throws(() => reviseV3(expired, parse('resume'), now + 2), /deadline/);
  for (const cmd of ['pause', 'update 改正文']) {
    const revised = reviseV3(expired, parse(cmd), now + 2);
    assert.deepEqual(revised.limits, ['deadline']);
    assert.throws(() => reviseV3(revised, parse('resume'), now + 3), /deadline/);
  }
  const renewed = reviseV3(expired, parse('resume --deadline 1m'), g.deadlineAt + 2);
  assert.equal(renewed.deadlineAt, g.deadlineAt + 2 + minute);
  assert.deepEqual(renewed.limits, []);
});

test('所有耗尽项必须逐一提高，传输尝试和响应分别受 turns 约束，取消不重复加算', () => {
  const g = Object.freeze({
    ...start('--deadline 1h 任务'),
    status: 'budget_limited',
    used: 250010,
    requests: 60,
    continuations: 8,
    attempts: 62,
    cancelled: 2,
    unknown: 1,
    transportMeasured: true,
    limits: ['budget'],
  });
  const t = g.deadlineAt;
  assert.deepEqual(limitsOf(g, t - 1), ['budget', 'turns', 'rounds']);
  assert.deepEqual(limitsOf(g, t), ['deadline', 'budget', 'turns', 'rounds']);
  assert.deepEqual(limitsOf({ ...start(), requests: 60 }, t), ['turns']);
  assert.deepEqual(limitsOf({ ...start(), cancelled: 60 }, t), []);
  const flags = ['--deadline 1h', '--budget 250011', '--turns 63', '--rounds 9'];
  for (const flag of flags) {
    const cmd = parse('resume ' + flags.filter((f) => f !== flag).join(' '));
    assert.throws(() => reviseV3(g, cmd, t), new RegExp(flag.split(' ')[0]));
  }
  for (const turns of [61, 62])
    assert.throws(
      () => reviseV3(g, parse(`resume --deadline 1h --budget 250011 --turns ${turns} --rounds 9`), t),
      /turns/,
    );
  const next = reviseV3(g, parse('resume ' + flags.join(' ')), t);
  assert.deepEqual(next.limits, []);
  assert.equal(next.status, 'active');
  for (const k of [
    'used',
    'requests',
    'unknown',
    'continuations',
    'attempts',
    'cancelled',
    'transportMeasured',
  ])
    assert.equal(next[k], g[k]);
});

test('分支先选唯一未结束目标，全部完成时只按最后出现位置选择，v2 只读', () => {
  const v1 = report(create('旧'), { status: 'complete', evidence: '已验收' });
  const v2 = { ...v2Goal(), updatedAt: now + 2 * minute };
  const v3 = done(start());
  const branch = [entry(V2, v2), entry(V3, v3), entry(ENTRY, v1)];
  assert.deepEqual(readBranch(branch), { v1, v2, v3, conflict: false, selected: v2 });
  for (const g of [v2, v1])
    for (const args of ['clear', 'pause', 'update 新目标', 'resume --deadline 2h'])
      assert.throws(() => reviseV3(g, parse(args), now));
  branch.push(entry(V2, done(v2)), entry(V3, v3));
  assert.equal(readBranch(branch).selected, v3);
  branch.push(entry(ENTRY, v1));
  assert.equal(readBranch(branch).selected, v1);
  for (const g of [v1, done(v2), v3]) assert.notEqual(reviseV3(g, parse('新目标'), now).id, g.id);
  for (const cmd of ['resume', 'pause', 'update x']) assert.throws(() => reviseV3(v3, parse(cmd), now));
});

test('降级后旧版能新建 v1，再升级检出冲突，精确清除 v3 不会抹掉 v1 或改写分叉', () => {
  const v3 = start();
  const branch = [entry(V3, v3)];
  const v1 = revise(current(branch), parseCommand('降级期间的目标'));
  branch.push(entry(ENTRY, v1));
  assert.deepEqual(readBranch(branch), { ...empty, v1, v3, conflict: true });
  assert.throws(() => reviseV3(v3, parse('clear --id ' + v1.id), now));
  const cleared = reviseV3(v3, parse('clear --id ' + v3.id), now + 1);
  assert.equal(cleared.revision, 2);
  branch.push(entry(V3, cleared));
  assert.deepEqual(readBranch(branch), { ...empty, v1, selected: v1 });
  assert.equal(readBranch(branch.slice(0, 2)).conflict, true);
  assert.equal(readBranch(branch.slice(0, 1)).selected, v3);
});

test('任意两版或三版未结束即冲突，各版清除只遮蔽自己的历史', () => {
  assert.deepEqual(readBranch([]), empty);
  for (const status of ['active', 'paused', 'blocked', 'budget_limited']) {
    const v1 = { ...create('旧'), status },
      v2 = { ...v2Goal(), status },
      v3 = { ...start(), status };
    const branch = [entry(ENTRY, v1), entry(V2, v2), entry(V3, v3)];
    for (const g of [v1, v2, v3]) assert.throws(() => reviseV3(g, parse('另开'), now), /未完成/);
    for (const omit of branch) {
      const pair = branch.filter((e) => e !== omit);
      for (const order of [pair, pair.toReversed()]) {
        assert.equal(readBranch(order).conflict, true);
        assert.equal(readBranch(order).selected, null);
      }
    }
    assert.deepEqual(readBranch(branch), { ...empty, v1, v2, v3, conflict: true });
    branch.push(entry(ENTRY, revise(v1, parseCommand('clear'))));
    assert.deepEqual(readBranch(branch), { ...empty, v2, v3, conflict: true });
    branch.push(entry(V2, { ...v2, revision: 2, status: 'cleared', event: 'cleared' }));
    assert.deepEqual(readBranch(branch), { ...empty, v3, selected: v3 });
    branch.push(entry(V3, reviseV3(v3, parse('clear'), now)));
    assert.deepEqual(readBranch(branch), empty);
  }
});

test('未知版本及各类型最新坏快照拒绝读取，不回退旧快照，也不把消息当快照', () => {
  const v3 = start();
  const good = entry(V3, v3);
  assert.throws(() => readBranch({}));
  assert.equal(
    readBranch([entry('other', null), good, { type: 'custom_message', customType: V3 }]).selected,
    v3,
  );
  for (const type of ['toolkit:goal', 'toolkit:goal:v4', 'toolkit:goal:other'])
    assert.throws(() => readBranch([entry(type, v3), good]), /未知/);
  for (const [type, g] of [
    [ENTRY, create('旧')],
    [V2, v2Goal()],
    [V3, v3],
  ]) {
    for (const data of [
      null,
      undefined,
      {},
      ...[
        { status: 'other' },
        { status: 'cleared' },
        { event: 'cleared' },
        { id: ' ' },
        { revision: 0 },
        { objective: ' ' },
        { used: -1 },
        { turns: 1001 },
        { unknown: 0.5 },
        { updatedAt: NaN },
        { evidence: null },
        { progress: 1 },
        { schema: 99 },
      ].map((patch) => ({ ...g, ...patch })),
    ])
      assert.throws(() => readBranch([entry(type, g), entry(type, data)]));
    if (type === ENTRY) continue;
    for (const patch of [
      { attempts: -1 },
      { cancelled: NaN },
      { deadlineAt: 0 },
      { deadlineAt: now + 1441 * minute },
      { deadlineAt: undefined },
      { limits: 'budget' },
      { limits: [1] },
      { limits: ['unknown'] },
    ])
      assert.throws(() => readBranch([entry(type, { ...g, ...patch })]));
  }
  assert.throws(() => readBranch([entry(V2, { ...v2Goal(), deadlineAt: null })]));
  for (const patch of [
    { transportMeasured: 1 },
    { result: null },
    { status: 'complete' },
    { contentRevision: 0 },
    { result: 'x'.repeat(4001) },
    { evidence: 'x'.repeat(1201) },
    { observations: 'invalid' },
    { review: false },
    { pendingActions: null },
    { checks: {} },
  ])
    assert.throws(() => readBranch([entry(V3, { ...v3, ...patch })]));
});

test('损坏的清除标记不能隐藏目标，合法的最新标记遮蔽同版本历史', () => {
  const v1 = create('旧');
  const v3 = start();
  const minimal = revise(v1, parseCommand('clear'));
  const full = reviseV3(v3, parse('clear'), now);
  for (const type of [V2, V3]) assert.throws(() => readBranch([entry(type, minimal)]));
  assert.throws(() => readBranch([entry(ENTRY, { ...minimal, id: '' })]));
  for (const patch of [{ used: -1 }, { deadlineAt: -1 }, { pendingActions: ['未核查'] }])
    assert.throws(() => readBranch([entry(V3, v3), entry(V3, { ...full, ...patch })]));
  assert.deepEqual(readBranch([entry(V3, v3), entry(V3, full), entry(ENTRY, minimal)]), empty);
});
