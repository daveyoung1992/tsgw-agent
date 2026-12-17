// Keep only aggregate counts from Pi's projection, never the transcript or tool arguments.
const estimate = chars => Math.ceil(chars / 4);
const size = value => typeof value === 'string' ? value.length : 0;

export function measure(system, render) {
  const sections = system.sections ?? {};
  const tools = system.toolsAdded ?? [];
  return {
    prompt: render(system).length, declarations: tools.length ? JSON.stringify(tools).length : 0,
    declared: tools.length, mcpDeclared: tools.filter(t => t.name.startsWith('mcp__')).length,
    skills: size(sections.skills), project: size(sections.project_context),
    codemode: size(sections.codemode), servers: size(sections.mcp_servers),
    toolkit: size(sections.agent_router) + size(sections.toolkit_orchestration),
  };
}

export function inventory(tools) {
  const result = { direct: 0, deferred: 0, codemode: 0, hidden: 0, other: 0, mcp: 0 };
  for (const tool of tools) {
    const key = ['direct','deferred','codemode','hidden'].includes(tool.exposure) ? tool.exposure : 'other';
    result[key]++;
    if (tool.name.startsWith('mcp__')) result.mcp++;
  }
  return result;
}

export function registerContext(pi, { getCurrentSystemMessage, getSystemMessageText }) {
  let last;
  const clear = () => { last = undefined; };
  pi.on('session_start', clear);
  pi.on('session_shutdown', clear);
  pi.on('context_with_system', event => {
    try {
      const system = getCurrentSystemMessage(event.messages);
      last = system && measure(system, getSystemMessageText);
    } catch { clear(); } // Optional telemetry must never break or rewrite a request.
  });
  pi.registerCommand('toolkit-context', {
    description: '查看最近一次系统提示和工具声明的估算开销，不发请求',
    async handler(_args, ctx) {
      const tools = pi.getAllTools();
      const counts = inventory(tools);
      const active = pi.getActiveTools().includes('codemode');
      const settings = pi.getSettings().codemode;
      const lines = [
        '当前工具注册表 · ' + tools.length + ' 项，其中 MCP ' + counts.mcp,
        ['direct','deferred','codemode','hidden','other'].map(k => k + ' ' + counts[k]).join(' · '),
        'Codemode ' + (active ? (settings?.mode ?? 'on') : '未激活') + ' · inlineBudget ' + (settings?.inlineBudget ?? 0),
        'MCP 的 codemode 通常计入 deferred。注册数与实际声明数可能不同。',
      ];
      if (last) {
        const show = (label, n) => label + ' ' + n + ' 字符，约 ' + estimate(n) + ' tokens';
        lines.push('最近一次模型调用前的 Pi 快照',
          show('系统提示',last.prompt),
          show('工具声明 ' + last.declared + ' 项（含 MCP ' + last.mcpDeclared + ' 项）',last.declarations),
          show('合计',last.prompt + last.declarations),
          '以下分项已含在系统提示内（约 tokens）',
          '项目指令 ' + estimate(last.project) + ' · 技能目录 ' + estimate(last.skills) +
          ' · Codemode ' + estimate(last.codemode) + ' · MCP 摘要 ' + estimate(last.servers) +
          ' · 套件提示 ' + estimate(last.toolkit),
          '按字符数 / 4 粗估，不含对话与工具结果。供应商转换和计费可能不同。');
      } else lines.push('本次加载后还没有可用的模型请求快照。');
      ctx.ui.notify(lines.join('\n'),'info');
    },
  });
}
