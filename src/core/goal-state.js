import { randomUUID } from 'node:crypto';

export const ENTRY = 'toolkit:goal:v1';
export const defaults = { rounds: 8, budget: 250000, turns: 60 };
const limits = { rounds: 100, budget: 10000000, turns: 1000 };
const statuses = ['active','paused','blocked','budget_limited','complete','cleared'];

export function checkedText(value, max = 1200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('请输入非空文本，长度上限 ' + max + ' 字符。');
  return value.trim();
}

function limit(key, value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > limits[key]) throw Error(key + ' 必须是 1–' + limits[key] + ' 的整数。');
  return value;
}

// Command options precede the objective. Never silently interpret a typo as a larger budget.
export function parseCommand(input) {
  let text = input.trim();
  if (!text) return { action:'status' };
  const match = /^(start|status|history|pause|resume|update|clear|help)(?=\s|$)/i.exec(text);
  const action = match ? match[1].toLowerCase() : 'start';
  if (match) text = text.slice(match[0].length).trim();
  const options = {};
  while (text.startsWith('--')) {
    if (/^--(\s|$)/.test(text)) { text = text.slice(2).trim(); break; }
    const option = /^--(rounds|budget|turns)(?:=|\s+)(\d+)(?=\s|$)/.exec(text);
    if (!option || !['start','resume','update'].includes(action) || Object.hasOwn(options,option[1]))
      throw Error('选项无效或重复。用 /goal help 查看用法。');
    options[option[1]] = limit(option[1],Number(option[2]));
    text = text.slice(option[0].length).trim();
  }
  if (action==='start' || action==='update') return { action, options, objective:checkedText(text,4000) };
  if (text) throw Error('命令不接受额外正文。用 /goal update 修改目标。');
  return { action, options };
}

export function snapshot(goal, event, fields = {}) {
  return { ...goal, ...fields, event, revision:goal.revision+1, updatedAt:Date.now() };
}

export function create(objective, options = {}) {
  const bounds = {...defaults};
  for (const key of Object.keys(bounds)) if (options[key] !== undefined) bounds[key] = limit(key,options[key]);
  return snapshot({ id:randomUUID(),revision:0,objective:checkedText(objective,4000),status:'active',...bounds,
    continuations:0,used:0,requests:0,unknown:0,stalls:0,progress:'',checkpoint:'',evidence:'',reason:'' }, 'created');
}

export function current(branch) {
  const entry = branch.findLast(e => e.type==='custom' && e.customType===ENTRY);
  const g = entry?.data;
  if (!g || g.status==='cleared') return null;
  if (!statuses.includes(g.status) || typeof g.id!=='string' || !g.id || !Number.isSafeInteger(g.revision)) throw Error('Goal 状态异常，停止自动推进。');
  checkedText(g.objective,4000);
  for (const key of Object.keys(defaults)) limit(key,g[key]);
  for (const key of ['continuations','used','requests','unknown','stalls'])
    if (!Number.isSafeInteger(g[key]) || g[key]<0) throw Error('Goal 计数异常，停止自动推进。');
  if (g.budgetBasis !== undefined && g.budgetBasis !== 'total' && g.budgetBasis !== 'growth') throw Error('未知预算口径。');
  if (g.budgetBasis === 'growth' && (![g.workUsed,g.contextTokens].every(n=>Number.isSafeInteger(n)&&n>=0) || g.workUsed>g.used)) throw Error('Goal 增量计数异常。');
  return g;
}

// Existing records (and explicit --budget) always keep their cumulative, cache-inclusive accounting.
export function startBudget(g, options) {
  if (options?.budget !== undefined) return g;
  // At start (and after a manual resume), the actual first input is the existing context.
  // getContextUsage() can be null after compaction or much smaller than the wire prompt.
  return {...g,budgetBasis:'growth',workUsed:0,contextTokens:0};
}
export const budgetUsed = g => g.budgetBasis==='growth' ? g.workUsed : g.used;
export const budgetLabel = g => g.budgetBasis==='growth'
  ? '新增估算 '+g.workUsed+'/'+g.budget+' · 累计 Token '+g.used
  : '累计 Token '+g.used+'/'+g.budget;

// An input may include the previous response as context, even on a cache miss.
// Account every output, plus positive input growth. A shrink establishes a lower baseline.
export function countUsage(g, total, output) {
  const used=g.used+total;
  if(g.budgetBasis!=='growth' || !total) return {used};
  const split=Number.isSafeInteger(output) && output>=0 && output<=total;
  const increment=split ? output+(g.contextTokens ? Math.max(0,total-output-g.contextTokens) : 0) : total;
  return {used,workUsed:g.workUsed+increment,contextTokens:total};
}
export function exhausted(g) {
  if (budgetUsed(g) >= g.budget) return 'Token 预算已用完';
  if (g.requests >= g.turns) return '主代理请求次数已达上限';
  if (g.continuations >= g.rounds) return '自动续跑次数已达上限';
}

export function revise(g, {action,options,objective}) {
  if (action==='start') {
    if (g && g.status!=='complete') throw Error('已有未完成目标，请先 /goal status 检查，使用 update、resume 或 clear。');
    return create(objective,options);
  }
  if (!g) throw Error('当前分支没有目标。');
  if (action==='clear') return { id:g.id, revision:g.revision+1, updatedAt:Date.now(), status:'cleared',event:'cleared' };
  if (g.status==='complete') throw Error('目标已完成，使用 /goal start 创建新目标。');
  if (action==='pause') return snapshot(g,'pause',{status:'paused',reason:'用户暂停'});
  if (options?.budget !== undefined) g={...g,budgetBasis:'total'};
  if (action==='update') return snapshot(g,'updated',{...options,objective,status:'paused',progress:'',checkpoint:'',reason:'目标已更新，等待确认继续'});
  if (action!=='resume' || g.status==='active') throw Error('仅可恢复暂停、阻塞或预算受限的目标。');
  const next = snapshot(g,'resumed',{...options,...(g.budgetBasis==='growth'?{contextTokens:0}:{}),status:'active',reason:'',stalls:0,checkpoint:g.progress});
  const reason = exhausted(next);
  if (reason) throw Error(reason+'。请用 /goal resume 指定更大的累计上限。');
  return next;
}

export function report(g, request) {
  if (g?.status !== 'active') throw Error('没有运行中的目标，恢复仅限用户操作。');
  const status = request.status;
  if (status==='complete') return snapshot(g,'completed',{status,evidence:checkedText(request.evidence),reason:''});
  if (status==='blocked' || status==='paused') return snapshot(g,status,{status,reason:checkedText(request.reason)});
  if (status!=='active') throw Error('状态无效。');
  const progress = checkedText(request.progress);
  return progress === g.progress ? g : snapshot(g,'progress',{progress});
}

export function account(g,message) {
  const u = message?.usage;
  const count = u?.totalTokens || ['input','output','cacheRead','cacheWrite'].reduce((n,k)=>n+(u?.[k]||0),0);
  const known = Number.isSafeInteger(count) && count>0;
  const cancelled=message.stopReason==='aborted';
  if (cancelled && !known) return g;
  const next = snapshot(g,'usage',{...countUsage(g,known ? count : 0,u?.output),
    requests:g.requests+Number(!cancelled),unknown:g.unknown+Number(!known)});
  if (g.status==='active' && (budgetUsed(next)>=g.budget || next.requests>=g.turns)) {
    return {...next, status:'budget_limited', event:'limit',reason:exhausted(next)};
  }
  return next;
}

export function settle(g) {
  const reason = exhausted(g);
  if (reason) return snapshot(g,'limit',{status:'budget_limited',reason});
  const stalls = g.progress && g.progress !== g.checkpoint ? 0 : g.stalls+1;
  if (stalls >= 2) return snapshot(g,'stalled',{status:'paused',stalls,reason:'连续两轮没有新的进度记录，请核对现场。'});
  return snapshot(g,'continue',{continuations:g.continuations+1,checkpoint:g.progress,stalls});
}
