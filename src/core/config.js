import { validateAgents } from './agents.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fileURLToPath } from 'node:url';

const names = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).toolkitSkills;
const defaults = {
  default:  { router: true, discussion: false, goal: true, context: true, orchestration: true, discovery: true, mcp: true },
  personal: { router: false, discussion: false, goal: true, context: true, orchestration: true, discovery: true, mcp: true },
  work:     { router: true, discussion: false, goal: true, context: true, orchestration: true, discovery: true, mcp: true },
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validate(value, fields) {
  if (!object(value) || Object.keys(value).some(k => !fields.includes(k))) throw Error('schema');
}

export function parseToolkit(value) {
  validate(value, ['schemaVersion', 'preset', 'modules', 'skills', 'classify', 'agents']);
  if (Object.hasOwn(value,'classify') && typeof value.classify !== 'boolean') throw Error('classify');
  const { schemaVersion, preset = 'default', modules = {}, skills = {} } = value;
  if (schemaVersion !== 1 || typeof preset !== 'string' || !Object.hasOwn(defaults, preset)) throw Error('version/preset');
  validate(modules, Object.keys(defaults.default));
  validate(skills, ['go','disable','enable']);
  const { disable = [], enable = [] } = skills;
  for (const values of [disable, enable]) {
    if (!Array.isArray(values) || values.some(n => !names.includes(n) || n === 'toolkit-orchestration')) throw Error('skill');
  }
  if (Object.values(modules).some(v => typeof v !== 'boolean') ||
      (Object.hasOwn(skills, 'go') && !['auto','on','off'].includes(skills.go))) throw Error('option');
  let agentsStatus = 'ready';
  try { validateAgents(value); } catch { agentsStatus = 'invalid'; }
  return { agentsStatus, preset, disable, enable, classify: value.classify ?? true, modules: { ...defaults[preset], ...modules }, go: skills.go ?? 'auto', status: 'configured' };
}

// Toolkit options are never read from a project. The previous router file remains independent.
export function loadToolkit(agentDir) {
  try {
    return parseToolkit(JSON.parse(readFileSync(join(agentDir, 'pi-toolkit.json'), 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return { ...parseToolkit({ schemaVersion: 1 }), status: 'defaults' };
    return { status: 'invalid', preset: 'none', go: 'off',
      modules: { router: false, discussion: false, goal: false, context: false, orchestration: false, discovery: false, mcp: false } };
  }
}
