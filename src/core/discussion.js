import { eligibility, hostStatus } from '../extension.js';
import { familyFor } from '../policy.js';
import { loadToolkit } from './config.js';
import { discussionRoleAllowed } from './agent-diagnostics.js';
import { mountDiscussion } from './discussion-controller.js';
import { memberMatches } from './discussion-member.js';
import * as team from './discussion-team.js';

export const discussionJournal = 'pi-agent-router:discussion:v1';

// The tool names alone do not guarantee Pi Web's notification or resume semantics.
function nativeTools(pi, ctx) {
  if (hostStatus(pi, ctx).status !== 'compatible') return false;
  const active = new Set(pi.getActiveTools());
  const tools = pi.getAllTools();
  return ['Agent', 'steer_subagent', 'stop_subagent'].every(name => {
    const tool = tools.find(t => t.name === name);
    return active.has(name) && tool?.exposure === 'model-only' && tool.sourceInfo?.path === '<inline:pi-web-subagents>';
  });
}

export function registerDiscussion(pi, { agentDir, routerFile, supported, lastImplementation }) {
  const permitted = (role, ctx) => discussionRoleAllowed(agentDir, ctx, role);
  const settings = ctx => {
    const options = loadToolkit(agentDir);
    if (!options.modules.discussion || !options.modules.router || options.agentsStatus !== 'ready') return;
    const { config } = eligibility(pi, ctx, routerFile);
    return config?.version === 2 ? config : undefined;
  };
  return mountDiscussion(pi, {
    journal: discussionJournal, team,
    parallelProvider: ctx => settings(ctx)?.policy?.parallelToolProvider,
    verifyMember: (ctx, member, end) => memberMatches(agentDir, ctx, member, end),
    compatible: (ctx, stopping) => nativeTools(pi, ctx) && (stopping || Boolean(settings(ctx))),
    optionsFor(ctx, distinct, signal) {
      const config = settings(ctx);
      if (!config) throw Error('讨论需要已启用的 v2 选模配置');
      const hostFamily = familyFor(config, ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
      return { config, supported, permitted, distinct, signal, hostFamily, avoidFamily: lastImplementation() };
    },
  });
}
