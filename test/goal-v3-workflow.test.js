import test from 'node:test';
import assert from 'node:assert/strict';
import { workflowGoal } from '../src/core/goal-v3-policy.js';

// 方案审核循环为内置工作流，各入口的外部技能仍可补充流程。
const COMPANY = new Set(['plan-review-loop', 'implement-plan-loop', 'toolkit-review', 'toolkit-testing']);
const MAC = new Set(['toolkit-orchestration', 'toolkit-review']);
const LOOPS = new Set(['plan-review-loop', 'implement-plan-loop']);
const REVIEW_ONLY = new Set(['plan-review-loop']);
const IMPLEMENT_ONLY = new Set(['implement-plan-loop']);
const UNRELATED = new Set(['toolkit-testing', 'toolkit-go-check']);
const NONE = new Set();

const label = (skills) => ' [' + ([...skills].join('/') || '无技能') + ']';
const run = (cases) => {
  const wrong = [];
  for (const [text, skills, expected] of cases) {
    const got = workflowGoal(text, skills);
    if (got !== expected)
      wrong.push(JSON.stringify(text) + label(skills) + ' → ' + got + '，期望 ' + expected);
  }
  assert.deepEqual(wrong, []);
};
const review = (texts) =>
  texts.flatMap((text) => [
    [text, COMPANY, 'plan-review-loop'],
    [text, LOOPS, 'plan-review-loop'],
    [text, MAC, 'plan-review-loop'],
    [text, UNRELATED, 'plan-review-loop'],
    [text, NONE, 'plan-review-loop'],
  ]);
const silent = (texts) =>
  texts.flatMap((text) => [
    [text, COMPANY, undefined],
    [text, MAC, undefined],
  ]);

test('用户点名的审核指令在对应入口启动评审 Goal', () => {
  run(
    review([
      '复审方案',
      '先审核一下',
      '审核一下文档',
      '再复审一下',
      '评审方案',
      '评估实施方案',
      'review 方案文档',
      '打磨方案',
      '审核',
    ]),
  );
});

test('自然措辞的审核指令同样启动，后续行是待审内容', () => {
  run(
    review([
      '先审核一下文档，重点检查迁移与回退',
      '审核一下这个方案',
      '复审方案，特别注意目标用户',
      '复审方案，重点看不需要目标用户的场景',
      '复审方案，先别实施',
      '评审一下当前的方案',
      '审核一下方案有什么问题',
      '请评审这份设计方案，给出修改建议',
      '审核一下方案，重点是如何回滚',
      '复审方案，重点看第一条是否会误删',
      '帮我审核 docs/migration.md，重点看数据回滚',
      '麻烦复审一下刚才的方案',
      '重新评审方案',
      '继续复审这份文档',
      '现在开始审核文档',
      '审查一遍这个计划',
      '审阅这份报告',
      '对迁移方案进行评审',
      '打磨一下方案',
      '评估一下方案',
      '请 review 方案文档',
      'review 一下 src/auth/plan.md',
      '审核一下文档\n# 迁移方案\n第一步停写入库',
    ]),
  );
});

test('实施指令只在有 implement-plan-loop 的入口触发，不落到评审技能', () => {
  run([
    ['好的，按方案实施', COMPANY, 'implement-plan-loop'],
    ['好的，按方案实施', LOOPS, 'implement-plan-loop'],
    ['好的，按方案实施', IMPLEMENT_ONLY, 'implement-plan-loop'],
    ['好的，按方案实施', MAC, undefined],
    ['好的，按方案实施', REVIEW_ONLY, undefined],
    ['好的，按方案实施', UNRELATED, undefined],
    ['好的，按方案实施', NONE, undefined],
    ['请按这份方案实施', COMPANY, 'implement-plan-loop'],
    ['按照上述计划执行', COMPANY, 'implement-plan-loop'],
    ['按方案落地', COMPANY, 'implement-plan-loop'],
    ['现在开始实施方案', COMPANY, 'implement-plan-loop'],
    ['好的，按方案执行', COMPANY, 'implement-plan-loop'],
  ]);
});

test('内置方案审核不依赖已安装的技能', () => {
  run([
    ['复审方案', IMPLEMENT_ONLY, 'plan-review-loop'],
    ['审核', IMPLEMENT_ONLY, 'plan-review-loop'],
    ['打磨方案', IMPLEMENT_ONLY, 'plan-review-loop'],
  ]);
});

test('裸审核指令使用已解析的上下文，明确的审核对象优先', () => {
  for (const request of ['审核一下', '复审一下', '审核']) {
    assert.equal(workflowGoal(request, NONE, 'plan'), 'plan-review-loop');
    assert.equal(workflowGoal(request, MAC, 'code'), 'toolkit-review');
    assert.equal(workflowGoal(request, NONE, 'code'), undefined);
  }
  assert.equal(workflowGoal('审核一下方案', MAC, 'code'), 'plan-review-loop');
  assert.equal(workflowGoal('复审代码', MAC, 'plan'), 'toolkit-review');
  assert.equal(workflowGoal('审核一下，只读', MAC, 'plan'), undefined);
});

test('代码、补丁、PR 的审核走 toolkit-review，不占用 plan-review-loop', () => {
  run([
    ['审核这段代码', COMPANY, 'toolkit-review'],
    ['评审 PR #42', COMPANY, 'toolkit-review'],
    ['审查补丁', COMPANY, 'toolkit-review'],
    ['审核这段代码', LOOPS, undefined],
    ['审核这段代码', REVIEW_ONLY, undefined],
    ['审核这段代码', MAC, 'toolkit-review'],
  ]);
});

test('引述里的指令不触发', () => {
  run(
    silent([
      '"复审方案"这句话是什么意思',
      '他说"好的，按方案实施"之后就走了',
      '在 README 里加一句"提交前请复审方案"',
      '把"审核一下文档"翻译成英文',
      '用户消息写的是：复审方案',
      '> 复审方案',
      '“打磨方案”',
      '复审方案，这句话我已经说过三遍了',
      '复审方案这条指令不生效',
      '以下是之前的对话记录：\n用户：复审方案',
    ]),
  );
});

test('否定的指令不触发', () => {
  run(
    silent([
      '不要审核方案',
      '不用自动复审文档',
      '别启动 Goal 来评审这份方案',
      '不要按方案实施',
      '不需要打磨方案，直接开始',
      '禁止自动创建 Goal',
      '停止审核',
      '不开启 Goal，直接说方案的问题',
      '复审方案，不用开目标',
      '好的，按方案实施，不需要 Goal',
      '按方案实施，先别执行',
      '按方案实施，不要实施',
      '复审方案，不设置 Goal',
      '复审方案，不做 Goal',
      '复审方案，不搞 Goal',
      '复审方案，不打算用 Goal',
      '审核方案，Goal 就不用了',
      '复审方案，不需要自动创建',
      '审核方案，不使用 Goal',
      '复审方案，不启用目标',
      '审核方案，不启动 Goal',
      '复审方案，暂时不要启动',
      '复审方案，先别开',
      '审核一下，不需要修改',
      '审核一下，明天再说',
      '复审方案，先不做任何事',
      '好的，按方案实施，先别动手',
      '审核一下，别开启Goal',
      '好的，按方案实施，但是不要启动 Goal',
      '好的，不要按方案实施',
    ]),
  );
});

test('只读请求不触发', () => {
  run(
    silent([
      '只读审核方案',
      '只读模式下评审这份文档',
      '评审方案，但只读，不要写文件',
      '审核一下文档，不要改任何东西',
    ]),
  );
});

test('一次性意见不触发循环', () => {
  run(
    silent([
      '审核方案，只提建议不要修改',
      '审核方案，仅输出审核意见',
      '复审方案，只审不修',
      '评审一下方案，仅供参考',
      '复审一轮方案就行，不用循环',
      '一次性给出审核意见就好',
      '仅给一轮意见，不用多轮评审',
    ]),
  );
});

test('机制解释不触发', () => {
  run(
    silent([
      '审核是怎么自动启动 Goal 的',
      '为什么复审方案会自动创建 Goal',
      '什么情况下会自动审核',
      '解释一下复审方案的触发规则',
      '审核方案的流程',
      '复审方案，能不能创建Goal',
      '审核方案失败了会自动重试吗',
      '复审方案这条命令是什么意思',
      '好的，按方案实施会不会自动开 Goal',
    ]),
  );
});

test('状态问题与状态汇报不触发', () => {
  run(
    silent([
      '现在有 Goal 在跑吗？',
      '审核进行到哪了？',
      '复审方案的是谁',
      '复审方案的话，明天再说',
      '复审方案的意义不大',
      '审核方案的邮件我转给你了',
      '复审方案了吗',
      '方案审核完了吗',
      '需要我审核方案吗',
      '是否需要复审方案',
      '评审方案这个 Goal 还要跑多久',
      '按方案实施了，但还是报错',
      '好的，按方案实施了吗',
      '好的，按方案实施过了',
    ]),
  );
});

test('只是含有触发词的普通句子或其它指令不扩大触发', () => {
  run(
    silent([
      '这个方案的审核流程还没定',
      '方案评审会议改到下午三点',
      '帮我看看这个方案',
      '检查一下配置有没有写错',
      '写一份审核报告',
      '方案里说要先评审再实施',
      '把方案实施步骤整理成清单',
      '审计一下账单',
      '评审会的时间定了',
      '审核员的工位在哪',
      '复审通过后通知我',
    ]),
  );
});

// Requests can include qualifiers about the desired check or name a deferred phase.
for (const [text, expected] of [
  ['审核一下这个方案有没有问题', 'plan-review-loop'],
  ['评审这份迁移方案，确认是否覆盖了回滚路径', 'plan-review-loop'],
  ['审核一下回滚方案，确保失败时不写入脏数据', 'plan-review-loop'],
  ['评审迁移方案，避免执行时丢数据', 'plan-review-loop'],
  ['先不要实施，先审核一下方案', 'plan-review-loop'],
  ['评估一下实施方案的可行性', 'plan-review-loop'],
  ['打磨一下这个方案', 'plan-review-loop'],
  ['那就按方案实施吧', 'implement-plan-loop'],
]) {
  test('正常措辞的真实指令不应被压掉：' + JSON.stringify(text), () => {
    assert.equal(workflowGoal(text, COMPANY), expected);
  });
}

// Additional paraphrases should follow the same workflow.
for (const [text, expected] of [
  ['审核一下方案有没有遗漏', 'plan-review-loop'],
  ['评审一下方案是否合理', 'plan-review-loop'],
  ['评估一下方案的优缺点', 'plan-review-loop'],
  ['打磨一下方案的细节', 'plan-review-loop'],
  ['审核一下方案的边界条件', 'plan-review-loop'],
  ['先别实施，先评审一下方案', 'plan-review-loop'],
]) {
  test('同距离改写的真实指令同样应触发：' + JSON.stringify(text), () => {
    assert.equal(workflowGoal(text, COMPANY), expected);
  });
}
