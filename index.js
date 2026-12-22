import * as piSdk from '@earendil-works/pi-coding-agent';
import { getCurrentSystemMessage, getSystemMessageText, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { join } from 'node:path';
import { register } from './src/extension.js';
import { registerAgents, roleOverridden } from './src/core/agent-diagnostics.js';
import { registerCron } from './src/core/cron/extension.js';
import { registerManagedGoal } from './src/core/goal-bridge.js';
import { registerContext } from './src/core/context.js';
import { registerMcp } from './src/core/mcp.js';
import { loadToolkit } from './src/core/config.js';
import { registerToolkit } from './src/core/toolkit.js';
import { registerDiscussion } from './src/core/discussion.js';

export default function agentRouter(pi) {
  const dir = piSdk.getAgentDir();
  const options = loadToolkit(dir);
  const routerFile = join(dir, 'agent-router.json');
  registerToolkit(pi, options, routerFile);
  registerAgents(pi, dir);
  if (options.status !== 'invalid') registerCron(pi, dir);
  if (options.modules.goal) registerManagedGoal(pi);
  if (options.modules.context) registerContext(pi, { getCurrentSystemMessage, getSystemMessageText });
  if (options.modules.mcp) registerMcp(pi, dir, piSdk.getPackageDir);
  if (options.modules.router) {
    // A registered batch must be checked before the ordinary per-call router runs.
    let implementation;
    if (options.modules.discussion) registerDiscussion(pi, {
      agentDir: dir, routerFile, supported: getSupportedThinkingLevels,
      lastImplementation: () => implementation?.(),
    });
    implementation = register(pi, routerFile, getSupportedThinkingLevels, options.classify,
      (ctx,name) => roleOverridden(dir,ctx.cwd,ctx.isProjectTrusted?.()===true,name));
  }
}
