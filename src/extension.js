import { readFileSync } from 'node:fs';
import { bounded, catalog, choose, parseConfig } from './router.js';

import { familyFor, inventory, selectorPool } from './policy.js';
import { snapshot } from './telemetry.js';

const guide = 'When creating a new Agent, give a focused task with constraints and acceptance criteria. Omit model for automatic routing unless a specific model was requested. Keep resume calls unchanged.';

export function hostStatus(pi, ctx) {
  if (ctx.sessionManager.getEntries().some(e => e.type === 'custom' && e.customType === 'pi-web:subagent')) {
    return { status: 'child' };
  }
  if (pi.getCommands().some(c => c.source === 'extension' && c.name === 'tsgw')) {
    return { status: 'tsgw-conflict' };
  }
  const tool = pi.getAllTools().find(t => t.name === 'Agent');
  const properties = tool?.parameters?.properties;
  if (!pi.getActiveTools().includes('Agent') ||
      !['prompt', 'model', 'resume'].every(k => properties?.[k]?.type === 'string')) {
    return { status: 'no-compatible-agent' };
  }
  return { status: 'compatible' };
}

export function eligibility(pi, ctx, path) {
  const host = hostStatus(pi, ctx);
  if (host.status !== 'compatible') return host;
  try {
    const config = parseConfig(JSON.parse(readFileSync(path, 'utf8')));
    return config ? { status: 'ready', config } : { status: 'disabled' };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'unconfigured' : 'invalid-config' };
  }
}

const hints = ' Use explore for lookups, investigate for root causes, plan for design, general-purpose for implementation, debug for reproducing & fixing, test for verification, review for independent checks, docs for documentation, research for provided sources and visual for provided images. Only use profiles listed by Agent. Supply external evidence through authorized parent tools. Do not retry failed writes automatically.';
const source = { rules: '直接规则', fallback: '分类回退', ai: 'AI 分类' };
const tier = { plan: '订阅优先', free: '免费候选', mixed: '混合通道', metered: '按量兜底' };
const route = d => [d.role, source[d.method], d.difficulty && '难度 ' + d.difficulty + '/5',
  d.risk === 'high' && '高风险', d.vision && '图像', d.longContext && '长上下文', d.crossFamily && '跨家族审查',
  d.model || '交回 Pi (' + d.status + ')', tier[d.service],
  d.service === 'plan' && d.remaining == null && '额度未知',
  d.selector && '分类器 ' + d.selector, d.ms + 'ms'].filter(Boolean).join(' · ');

export function register(pi, path, supported, classify = true, overridden = () => false) {
  const pending = new Map();
  const recent = [];
  let implementationFamily;
  pi.on('session_start', () => { pending.clear(); recent.length = 0; implementationFamily = undefined; });
  pi.on('agent_end', () => pending.clear());
  pi.on('before_agent_start', (event, ctx) => {
    const { config } = eligibility(pi, ctx, path);
    if (!config) return;
    const { sections } = event.systemPromptOptions;
    // Pi Web already supplies the role list in Agent's schema. Keep the full
    // fallback only when the independent orchestration guidance isn't active.
    sections.agent_router = sections.toolkit_orchestration
      ? 'Omit model for automatic routing unless explicitly requested. Keep resume unchanged. Supply external evidence through authorized parent tools.'
      : guide + (config.version === 2 ? hints : '');
  });

  pi.on('tool_call', async (event, ctx) => {
    const { input, toolName, toolCallId } = event;
    if (toolName !== 'Agent' || input?.resume || typeof input?.prompt !== 'string' || !input.prompt.trim()) return;
    const started = Date.now();
    const { config } = eligibility(pi, ctx, path);
    if (!config) return;
    const role = input.subagent_type?.trim() || 'general-purpose';
    if (config.version === 2 && !Object.hasOwn(config.policy.roles, role)) return;
    // A workspace override can redefine the job. Respect native resolution and skip our policy.
    if (config.version === 2) {
      try { if (overridden(ctx,role)) return; } catch { return; }
    }
    const implementation = ['general-purpose','debug'].includes(role);
    if (!classify && config.version !== 2) return;
    if (input.model) {
      if (implementation && config.version === 2) implementationFamily = familyFor(config, input.model);
      return;
    }
    let outcome;
    try {
      const policy = classify ? config : { ...config, policy: { ...config.policy, selectors: [] } };
      outcome = await choose(ctx, policy, supported, input, implementationFamily);
    } catch (error) {
      outcome = { status: error?.name === 'TimeoutError' ? 'timeout' : 'unavailable' };
    }
    if (ctx.signal?.aborted) return;
    if (outcome.model) input.model = outcome.model;
    const decision = { ...outcome, ms: Date.now() - started };
    if (config.version === 2) {
      if (implementation) implementationFamily = familyFor(config, outcome.model);
      if (toolCallId) pending.set(toolCallId, decision);
      try { ctx.ui?.notify?.(route(decision), outcome.model ? 'info' : 'warning'); }
      catch { /* A closed UI must not block an Agent call. */ }
    }
    recent.unshift(decision);
    if (recent.length > 8) recent.pop();
  });

  pi.on('tool_result', event => {
    if (event.toolName !== 'Agent') return;
    const decision = pending.get(event.toolCallId);
    if (!decision) return;
    pending.delete(event.toolCallId);
    const text = '选模 · ' + route(decision) + (event.isError ? ' · 调用报错，未自动重试' : '');
    const details = event.details && typeof event.details === 'object' && !Array.isArray(event.details)
      ? event.details : { originalDetails: event.details };
    return { content: [...event.content, { type: 'text', text }],
      ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
      details: { ...details, agentRouter: decision } };
  });

  pi.registerCommand('toolkit-models', {
    description: '显示当前会话允许的路由组、档位和套餐信号，不调用推理',
    async handler(_args, ctx) {
      const { status, config } = eligibility(pi, ctx, path);
      if (!config) return ctx.ui.notify('选模 ' + status, 'info');
      try {
        const [registry, live] = await bounded(ctx, config.timeoutMs, signal => Promise.all([
          catalog(ctx, config, supported, signal), config.policy?.liveMagpie ? snapshot(signal) : {},
        ]));
        const rows = config.version === 2 ? [...inventory(config, registry.entries, live).values()].map(m =>
          [m.id, m.levels.join('/'), tier[m.kind], m.remaining == null ? '额度未知' : Math.round(m.remaining) + '%',
           m.image && '图像'].filter(Boolean).join(' · ')) : registry.choices.map(c => c.key);
        ctx.ui.notify(['可用候选 ' + rows.length + ' · 额度为组内供应商估计，实际路由由网关决定', ...rows].join('\n'), 'info');
      } catch { ctx.ui.notify('无法读取模型目录', 'warning'); }
    },
  });

  pi.registerCommand('agent-router', {
    description: '显示选模策略、当前候选和本会话最近八次自动决策（不调用模型）',
    async handler(_args, ctx) {
      const { status, config } = eligibility(pi, ctx, path);
      const lines = ['agent-router ' + status, path];
      if (status === 'tsgw-conflict') lines.push('已让出选模，检测到 pi-tsgw 扩展。');
      if (status === 'no-compatible-agent') lines.push('请启用 Pi Web 内置子代理并重新加载当前会话。');
      if (config) {
        try {
          const [registry, data] = await bounded(ctx, config.timeoutMs, signal => Promise.all([
            catalog(ctx, config, supported, signal), config.policy?.liveMagpie ? snapshot(signal) : {},
          ]));
          if (config.version === 2) {
            const pool = inventory(config, registry.entries, data);
            lines.push('v2 · ' + Object.keys(config.policy.roles).length + ' 个角色策略 · ' + pool.size + ' 个候选',
              '可用分类器 ' + (classify && selectorPool(config, pool).map(s => s.alias).join(' → ') || '无，使用规则'),
              '额度数据 ' + (Object.keys(data.quotas || {}).length ? '已读取' : '未知') + '，路由组不保证最终上游',
              ...Array.from(pool.values(), m => m.id + ' · ' + m.levels.join('/') + ' · ' + tier[m.kind]));
          } else {
            lines.push('v1 · 可选组合 ' + registry.choices.length, ...registry.choices.map(c => c.key));
          }
        } catch { lines.push('模型目录读取失败'); }
      }
      if (recent.length) lines.push('最近自动决策', ...recent.map(d => d.method ? route(d) :
        [d.status, d.selector, d.model].filter(Boolean).join(' → ')));
      ctx.ui.notify(lines.join('\n'), 'info');
    },
  });
  // Read at discussion registration, using the same review preference as ordinary routing.
  return () => implementationFamily;
}
