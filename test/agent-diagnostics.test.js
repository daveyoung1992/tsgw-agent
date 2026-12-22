import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { catalog, readTemplates, renderProfiles } from '../src/core/agents.js';
import { registerAgents, roleOverridden } from '../src/core/agent-diagnostics.js';

const hash = data => createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'agent-diagnostics-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, '.pi', 'agent');
  const project = join(home, 'project');
  const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data)); };
  mkdirSync(join(agent, 'agents'), { recursive: true });
  mkdirSync(project, { recursive: true });
  const templates = readTemplates();
  for (const [role, text] of Object.entries(templates)) put(join(agent, 'agents', `${role}.md`), text);
  const notices = [];
  let command;
  const pi = {
    registerCommand: (name, opts) => { command = { name, ...opts }; },
    getAllTools: () => [{ name: 'Agent' }], getActiveTools: () => ['Agent'],
  };
  registerAgents(pi, agent);
  const run = async (args, { cwd = project, trusted = false } = {}) => {
    notices.length = 0;
    await command.handler(args, { cwd, isProjectTrusted: () => trusted, ui: { notify: (text, level) => notices.push({ text, level }) } });
    return notices.at(-1);
  };
  const statePath = join(home, '.local', 'share', 'pi-agent-router', 'agents-state.json');
  return { home, agent, project, templates, put, run, command, statePath };
}

test('registers /toolkit-agents and sync is a read-only preview describing npm updates', async t => {
  const f = fixture(t);
  assert.equal(f.command.name, 'toolkit-agents');
  const before = readdirSync(f.home, { recursive: true }).sort();
  const output = await f.run('sync');
  assert.match(output.text, /sync 只读/);
  assert.match(output.text, /受管更新器从 npm/);
  assert.ok(!output.text.includes('fleet.py'));
  assert.match(output.text, /不写入/);
  assert.doesNotMatch(output.text, /ops\/release\.py/);
  assert.deepEqual(readdirSync(f.home, { recursive: true }).sort(), before);
});

test('roleOverridden follows template, hand edits, overrides, state and symlinks', t => {
  const f = fixture(t);
  const review = join(f.agent, 'agents', 'review.md');
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), false);
  writeFileSync(review, f.templates.review + '\nlocal edit');
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), true);
  writeFileSync(review, f.templates.review);

  f.put(join(f.project, '.pi', 'agents', 'review.md'), 'local project role');
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), false);
  assert.equal(roleOverridden(f.agent, f.project, true, 'review'), true);
  rmSync(join(f.project, '.pi'), { recursive: true, force: true });

  const config = { schemaVersion: 1, agents: { profiles: { review: { tools: ['read'] } } } };
  f.put(join(f.agent, 'pi-toolkit.json'), config);
  const target = renderProfiles(config, f.templates);
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), true);
  writeFileSync(review, target.profiles.review);
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), false);
  f.put(f.statePath, { version: 1, release: 'r1', profiles: {
    review: { sha256: hash(Buffer.from('different')), templateSha256: hash(Buffer.from(f.templates.review)), owned: true },
  } });
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), true);
  rmSync(f.statePath);
  rmSync(review);
  symlinkSync(join(f.home, 'outside.md'), review);
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), true);
});

test('in-place edits to aliases invalidate cached resolution and global custom roles are visible', async t=>{
  const f=fixture(t);
  const alias=join(f.project,'.pi','agents','alias.md');
  f.put(alias,'---\nname: helper\ntools: read\n---\n');
  assert.equal(roleOverridden(f.agent,f.project,true,'review'),false);
  f.put(alias,'---\nname: Review\ntools: read, bash\n---\n');
  assert.equal(roleOverridden(f.agent,f.project,true,'review'),true);
  f.put(join(f.agent,'agents','misc.md'),'---\nname: archive\ntools: read\n---\n');
  assert.ok((await f.run('status')).text.includes('global/archive'));
});

test('status and doctor separate builtins, stay desensitized and avoid project reads when untrusted', async t => {
  const f = fixture(t);
  const marker = 'private-role-body-fixture';
  const secret = 'fixture-secret-marker';
  f.put(join(f.project, '.pi', 'agents', 'review.md'), `---\ntools: read, edit, bash\nmcp: on\n---\n${marker}`);
  f.put(join(f.agent, 'pi-toolkit.json'), { schemaVersion: 1, agents: { profiles: { review: { tools: [] } } } });
  const status = await f.run('', { trusted: false });
  assert.match(status.text, /内置角色/);
  assert.match(status.text, /项目\/工作区角色/);
  assert.match(status.text, /工作区未信任/);
  assert.match(status.text, /review · 来源 global/);
  const doctor = await f.run('doctor', { trusted: false });
  assert.match(doctor.text, /宿主总开关/);
  assert.match(doctor.text, /内置权限（宿主管理）/);
  assert.match(doctor.text, /项目权限/);
  assert.match(doctor.text, /agents\.profiles\.review\.tools/);
  assert.ok(!doctor.text.includes(marker) && !doctor.text.includes(f.home) && !doctor.text.includes(secret));
  const trusted = await f.run('doctor', { trusted: true });
  assert.match(trusted.text, /同名覆盖：project\/review/);
  assert.match(trusted.text, /项目权限差异：project\/review.*extra-tools/);
  assert.ok(!trusted.text.includes(marker));
});

test('diff distinguishes match, local modification, config change, template change and invalid state', async t => {
  const f = fixture(t);
  const review = join(f.agent, 'agents', 'review.md');
  const templateSha = hash(Buffer.from(f.templates.review));
  const target = renderProfiles({}, f.templates);
  f.put(f.statePath, { version: 1, release: 'r1', profiles: {
    review: { sha256: hash(Buffer.from(target.profiles.review)), templateSha256: templateSha, owned: true },
  } });
  let report = await f.run('diff', { trusted: false });
  assert.match(report.text, /review .*状态 match/);
  assert.match(report.text, /上次同步 recorded/);

  writeFileSync(review, f.templates.review + '\nprivate-local-body');
  report = await f.run('diff', { trusted: false });
  assert.match(report.text, /review .*local-modification/);
  assert.ok(!report.text.includes('private-local-body'));

  writeFileSync(review, f.templates.review);
  f.put(join(f.agent, 'pi-toolkit.json'), { schemaVersion: 1, agents: { profiles: { review: { tools: ['read'] } } } });
  report = await f.run('diff', { trusted: false });
  assert.match(report.text, /review .*config-change/);

  f.put(join(f.agent, 'pi-toolkit.json'), { schemaVersion: 1 });
  f.put(f.statePath, { version: 1, release: 'r1', profiles: {
    review: { sha256: hash(Buffer.from(target.profiles.review)), templateSha256: '0'.repeat(64), owned: true },
  } });
  report = await f.run('diff', { trusted: false });
  assert.match(report.text, /template-change/);
  assert.match(roleOverridden(f.agent, f.project, false, 'review') ? 'true' : 'false', /true/);

  rmSync(f.statePath);
  symlinkSync(join(f.home, 'outside-state.json'), f.statePath);
  report = await f.run('diff', { trusted: false });
  assert.match(report.text, /受管清单：.*异常/);
  assert.match(report.text, /state-invalid/);
  assert.equal(roleOverridden(f.agent, f.project, false, 'review'), true);
  assert.deepEqual(Object.keys(catalog).sort(), ['debug', 'docs', 'investigate', 'research', 'review', 'test', 'visual']);
});
