import { summary } from './goal-v3-policy.js';

const count = n => Number.isSafeInteger(n) && n >= 0;
const fmt = n => count(n) ? n.toLocaleString('en-US') : '—';
function duration(ms) {
  if (!count(ms)) return '—';
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

// Preserve the immutable terminal snapshot for history. The delivery, not a
// second mutable write, retires the active goal on this branch.
export function currentGoal(g, ctx) {
  if (g?.schema !== 3 || g.status !== 'complete') return g;
  return ctx.sessionManager.getBranch().some(e => e.type === 'custom_message' &&
    e.customType === 'goal-v3-summary' && e.display === true && e.details?.goalId === g.id &&
    e.details.revision === g.revision && typeof e.content === 'string' && e.content.trim() &&
    (e.details.status === 'complete' || (e.details.status === undefined && e.content.startsWith('Goal · complete ·'))))
    ? null : g;
}

function totals(g, host) {
  let child;
  try {
    if (count(g.startedAt)) child = host?.childUsage?.(g.startedAt);
    if (child && !['count', 'requests', 'inputTokens', 'outputTokens', 'elapsedMs'].every(k => count(child[k])))
      child = undefined;
  } catch { child = undefined; }
  const partial = !child || child.partial || g.unknown > 0;
  const total = g.used + (child ? child.inputTokens + child.outputTokens : 0);
  const rows = [
    `**目标已完成** · 用时 ${duration(g.elapsedMs)} · ${partial ? '已统计' : '累计'} ${fmt(total)} Token（含缓存）`,
    `主代理 · ${fmt(g.requests)} 次响应 · 输入 ${fmt(g.inputTokens)} · 输出 ${fmt(g.outputTokens)}`,
  ];
  if (child?.count) rows.push(`子代理 · ${fmt(child.count)} 个 · ${fmt(child.requests)} 次响应 · 输入 ${fmt(child.inputTokens)} · 输出 ${fmt(child.outputTokens)} · 累计用时 ${duration(child.elapsedMs)}（可并行）`);
  if (!child) rows.push('子代理统计不可用，仅列主代理用量。');
  else if (child.partial) rows.push('部分子代理记录不可用，以上仅含已核实用量。');
  if (g.unknown) rows.push(`有 ${fmt(g.unknown)} 次用量未确认。`);
  return rows.join('  \n');
}

export function delivery(g, host) {
  const content = g.status !== 'complete' ? summary(g) : [
    g.result,
    ...(g.evidence && !g.result.includes(g.evidence) ? ['**验收依据**\n\n' + g.evidence] : []),
    '---', totals(g, host),
  ].join('\n\n');
  return { customType: 'goal-v3-summary', display: true, content,
    details: { goalId: g.id, revision: g.revision, status: g.status } };
}
