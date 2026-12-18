import { lstatSync, realpathSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eligibility, hostStatus } from '../extension.js';

import { orchestrationGuide } from './orchestration.js';
import { detectSpecialists } from './specialists.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const {version, toolkitSkills} = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const coreName = 'toolkit-orchestration';
const goName = 'toolkit-go-check';
const skillFile = name => join(root, 'skills', name, 'SKILL.md');
const alternatives = {
  'toolkit-git-commit': ['tsgw-git-commit'], 'toolkit-github': ['tsgw-github'],
  'toolkit-go': ['tsgw-programmer-go'], 'toolkit-design-docs': ['tsgw-mk-docs'],
  'toolkit-gitlab': ['tsgw-gitlab'], 'toolkit-model-check': ['tsgw-model-test'],
  'toolkit-web-research': ['tsgw-search'], 'toolkit-browser-check': ['browser-verification'],
  'toolkit-testing': ['verification-loop'], 'toolkit-java': ['java-coding-standards'],
  'toolkit-frontend': ['frontend-patterns'], 'toolkit-database': ['postgres-patterns'],
  'toolkit-containers': ['docker-patterns'],
};
const scoped = new Set(['toolkit-java','toolkit-frontend','toolkit-database','toolkit-containers']);

export function planSkills(options, cwd, trusted, skills) {
  const existing = new Set(skills.map(s => s.name));
  const core = owned(skills, coreName);
  const active = options.modules.discovery && core === 'package';
  const detected = new Set(active && trusted ? detectSpecialists(cwd) : []);
  const result = new Map();
  for (const name of toolkitSkills.slice(1)) {
    let reason = 'enabled';
    const forced = options.enable?.includes(name);
    if (!active || options.disable?.includes(name)) reason = 'disabled';
    else if (existing.has(name)) reason = 'already-present';
    else if (!forced && alternatives[name]?.some(k => existing.has(k))) reason = 'existing-alternative';
    else if (name === goName) reason = discover(forced && options.go !== 'off' ? {...options,go:'on'} : options, cwd, trusted, skills);
    else if (scoped.has(name) && !trusted) reason = 'untrusted';
    else if (scoped.has(name) && !forced && !detected.has(name)) reason = 'no-marker';
    else if (name === 'toolkit-go' && options.go === 'off') reason = 'disabled';
    else if (name === 'toolkit-media' && !forced && options.preset === 'work') reason = 'optional';
    else if (name === 'toolkit-gitlab' && !forced && options.preset === 'personal') reason = 'optional';
    result.set(name, reason);
  }
  return result;
}

function owned(skills, name) {
  const skill = skills.find(s => s.name === name);
  if (!skill) return 'absent';
  try {
    return realpathSync(skill.filePath) === realpathSync(skillFile(name)) ? 'package' : 'external';
  } catch { return 'unknown'; }
}

export function discover(options, cwd, trusted, skills) {
  if (!options.modules.discovery || options.go === 'off') return 'disabled';
  if (!trusted) return 'untrusted';
  if (owned(skills, coreName) !== 'package') return 'core-filtered-or-shadowed';
  if (skills.some(s => s.name === goName)) return 'already-present';
  if (options.go === 'on') return 'enabled';
  const marker = ['go.mod','go.work'].some(name => {
    try { return lstatSync(join(cwd, name)).isFile(); } catch { return false; }
  });
  return marker ? 'enabled' : 'no-go-marker';
}

export function registerToolkit(pi, options, routerFile) {
  let discovery = 'pending';
  let decisions = new Map();
  const state = ctx => hostStatus(pi, ctx).status;
  // Resource discovery has an event context, not the command context.
  const skills = () => pi.getCommands().filter(c => c.source === 'skill')
    .map(c => ({ name: c.name.slice('skill:'.length), filePath: c.sourceInfo?.path }));
  pi.on('resources_discover', (event, ctx) => {
    if (state(ctx) === 'child') { discovery = 'child'; return; }
    decisions = planSkills(options, event.cwd, ctx.isProjectTrusted?.() === true, skills());
    if (decisions.get('toolkit-codemode') === 'enabled' && !pi.getActiveTools().includes('codemode') &&
        !options.enable?.includes('toolkit-codemode')) decisions.set('toolkit-codemode', 'codemode-inactive');
    discovery = decisions.get(goName);
    const skillPaths = [...decisions].filter(([,state]) => state === 'enabled').map(([name]) => skillFile(name));
    if (skillPaths.length) return { skillPaths };
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (!options.modules.orchestration || !pi.getActiveTools().includes('Agent')) return;
    if (state(ctx) !== 'compatible') return;
    const list = event.systemPromptOptions.skills ?? [];
    if (owned(list, coreName) === 'package') event.systemPromptOptions.sections.toolkit_orchestration = orchestrationGuide(list.map(s => s.name), options.modules.router && options.modules.discussion);
  });
  pi.registerCommand('toolkit-skills', {
    description: '查看套件技能来源和未启用原因',
    handler: async (_args, ctx) => {
      const list = skills();
      ctx.ui.notify(toolkitSkills.map(name => {
        const origin = owned(list, name);
        return name + ' · ' + (origin === 'absent' ? decisions.get(name) || 'absent' : origin);
      }).join('\n'), 'info');
    },
  });
  const status = (verbose, ctx) => {
    const host = state(ctx);
    const list = skills();
    const router = options.modules.router ? eligibility(pi, ctx, routerFile).status : 'disabled';
    const lines = ['pi-agent-router ' + version + ' · ' + options.preset + ' · ' + options.status,
      '选模 ' + router + ' · AI 分类开关 ' + (options.classify ? 'on' : 'off') + ' · 委派提示开关 ' + (options.modules.orchestration ? 'on' : 'off'),
      coreName + ' ' + owned(list, coreName), goName + ' ' + owned(list, goName) + ' (' + discovery + ')'];
    if (verbose || options.modules.discussion) {
      const mode = !options.modules.discussion ? '关闭' : !options.modules.router ? '需要先开启选模模块' :
        router === 'ready' && eligibility(pi, ctx, routerFile).config?.version === 2 ? '已注册 /discuss，启动时核对原生工具与只读角色' : '需要 v2 选模和 Pi Web 内置 Agent';
      lines.push('讨论 · ' + mode);
    }
    if (options.agentsStatus === 'invalid') lines.push('角色配置未通过校验，现有角色未变。请检查 /toolkit-agents doctor。');
    if (options.status === 'invalid') lines.push('pi-toolkit.json 格式或版本无效。扩展模块已停用，修正后 /reload。');
    if (host === 'tsgw-conflict') lines.push('检测到 TSGW，保留其委派和选模。');
    if (verbose) {
      lines.push('角色来源和权限请用 /toolkit-agents doctor 查看。');
      lines.push('工作区信任 ' + (ctx.isProjectTrusted?.() === true ? 'yes' : 'no'),
        'Pi 可见 Skills ' + list.length + ' · 仅本地检查，未验证外部服务');
      if (discovery === 'enabled' && owned(list, goName) !== 'package') lines.push('Go Skill 未按预期加载，请检查来源与过滤设置。');
    }
    ctx.ui.notify(lines.join('\n'), options.status === 'invalid' ? 'warning' : 'info');
  };
  for (const name of ['toolkit','toolkit-doctor']) {
    pi.registerCommand(name, { description: '查看本地套件模块、选模状态与技能来源',
      handler: async (_args, ctx) => status(name === 'toolkit-doctor', ctx) });
  }
}
