import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { discussionRoleAllowed, roleOverridden } from '../src/core/agent-diagnostics.js';
import { readTemplates, renderProfiles } from '../src/core/agents.js';

const roles = ['plan', 'investigate', 'review', 'research'];
const hash = text => createHash('sha256').update(text).digest('hex');
const toolkit = profiles => ({ schemaVersion: 1, agents: { profiles } });
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}
function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'discussion-roles-'));
  const agent = join(home, '.pi', 'agent'), cwd = join(home, 'project');
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  const ctx = { cwd, isProjectTrusted: () => true };
  const file = name => join(agent, 'agents', `${name}.md`);
  const settings = join(agent, 'agents', 'settings.json');
  const config = join(agent, 'pi-toolkit.json');
  const state = join(home, '.local', 'share', 'pi-agent-router', 'agents-state.json');
  const templates = readTemplates();
  for (const [name, text] of Object.entries(templates)) put(file(name), text);
  put(settings, { version: 1, builtInEnabled: true, maxConcurrent: 3 });
  const allowed = name => discussionRoleAllowed(agent, ctx, name);
  return { agent, cwd, ctx, file, settings, config, state, templates, allowed };
}

test('only builtin plan and the three exact global roles qualify, independently of model routing', t => {
  const f = fixture(t);
  for (const role of roles) assert.equal(f.allowed(role), true, role);
  for (const role of ['explore', 'general-purpose', 'debug', 'docs', 'test', 'visual', 'Review', ' plan',
    '../review', 'constructor', '__proto__', '', null, undefined, ['review']]) assert.equal(f.allowed(role), false);
  f.ctx.model = { provider: 'faux', id: 'chair' };
  put(f.config, { schemaVersion: 1, modules: { router: true, discussion: true } });
  put(join(f.agent, 'agent-router.json'), {
    version: 2, enabled: true, liveMagpie: false, timeoutMs: 1000, classificationMs: 100,
    models: { demo: { model: 'faux/demo', family: 'demo', levels: ['low'], plans: [], free: ['fixture'] } },
    selectors: ['demo'], reserve: ['', '', ''],
    roles: Object.fromEntries([...roles, 'general-purpose'].map(role => [role, Array(3).fill('demo:low')])),
  });
  for (const role of roles) assert.equal(f.allowed(role), true);
  rmSync(f.file('review'));
  assert.equal(f.allowed('review'), false);
  put(f.file('plan'), f.templates.review.replace('name: review', 'name: plan'));
  assert.equal(f.allowed('plan'), false);
});

test('the Pi Web master switch is mandatory on every call and disabledBuiltIns only targets builtins', t => {
  const f = fixture(t);
  put(f.settings, { builtInEnabled: true, disabledBuiltIns: ['  PlAn ', 'review'] });
  assert.equal(f.allowed('plan'), false);
  assert.equal(f.allowed('review'), true);
  put(f.settings, { builtInEnabled: true, enabled: false, disabledBuiltIns: ['explore'] });
  assert.equal(f.allowed('plan'), true);
  for (const settings of [{ enabled: true }, { builtInEnabled: false, enabled: true }, { builtInEnabled: 'true' },
    { builtInEnabled: true, disabledBuiltIns: 'plan' }, '\uFEFF{"builtInEnabled":true}', '{']) {
    put(f.settings, settings);
    for (const role of roles) assert.equal(f.allowed(role), false);
  }
  rmSync(f.settings);
  for (const role of roles) assert.equal(f.allowed(role), false);
});

test('only the current enabled rendering qualifies after a tool reduction or revocation', t => {
  const f = fixture(t);
  const config = toolkit({ review: { skills: [], tools: ['find', 'read', 'read'] }, visual: { enabled: false } });
  put(f.config, config);
  assert.equal(f.allowed('review'), false);
  const reduced = renderProfiles(config).profiles.review;
  put(f.file('review'), reduced);
  assert.equal(f.allowed('review'), true);
  put(f.file('review'), reduced.replace('read, find', 'read'));
  assert.equal(f.allowed('review'), false);
  put(f.file('review'), reduced);
  config.agents.profiles.review.enabled = false;
  put(f.config, config);
  assert.equal(f.allowed('review'), false);
  put(f.file('review'), renderProfiles(config).profiles.review);
  assert.equal(f.allowed('review'), false);
  assert.equal(f.allowed('investigate'), true);
  put(f.file('review'), f.templates.review);
  for (const invalid of ['{', { schemaVersion: 2 }, toolkit({ review: { model: 'faux/demo' } }),
    toolkit({ review: { tools: [] } }), toolkit({ review: { tools: ['bash'] } }),
    toolkit({ review: { skills: ['toolkit-review'] } })]) {
    put(f.config, invalid);
    assert.equal(f.allowed('review'), false);
  }
});

test('full bytes must match, even for edits invisible to the diagnostic permission summary', t => {
  const f = fixture(t);
  const original = f.templates.review;
  const toolLine = 'tools: read, grep, find, ls';
  for (const changed of [original + ' ', original.replaceAll('\n', '\r\n'), original.replace(toolLine + '\n', ''),
    ...['[]', 'all', 'read, bash', 'read, ext:demo', 'read, powershell', 'read, edit', 'read, write']
      .map(tools => original.replace(toolLine, `tools: ${tools}`)),
    ...['enabled: false', 'model: faux/demo', 'skills: [toolkit-review]', 'load_skills: true', 'extensions: demo',
      'load_extensions: true', 'mcp: on', 'codemode: on', 'codemode: inherit', 'inherit_context: true',
      '  model: faux/demo', '"tools": all'].map(extra => original.replace(toolLine, `${toolLine}\n${extra}`))]) {
    put(f.file('review'), changed);
    assert.equal(f.allowed('review'), false);
  }
});

test('a matching template with malformed YAML must not grant the host fallback tools', async t => {
  const f = fixture(t);
  const kit = join(f.cwd, 'kit');
  put(join(kit, 'package.json'), { type: 'module', toolkitSkills: [] });
  const core = join(kit, 'src', 'core');
  mkdirSync(core, { recursive: true });
  for (const file of ['agent-diagnostics.js', 'agents.js', 'config.js']) {
    copyFileSync(new URL(`../src/core/${file}`, import.meta.url), join(core, file));
  }
  for (const [role, text] of Object.entries(f.templates)) put(join(kit, 'profiles', `${role}.md`), text);
  const api = await import(pathToFileURL(join(core, 'agent-diagnostics.js')));
  assert.equal(api.discussionRoleAllowed(f.agent, f.ctx, 'review'), true);
  const broken = f.templates.review.replace('description: ', 'description: invalid: ');
  put(join(kit, 'profiles', 'review.md'), broken);
  put(f.file('review'), broken);
  assert.equal(api.roleOverridden(f.agent, f.cwd, true, 'review'), false);
  assert.equal(api.discussionRoleAllowed(f.agent, f.ctx, 'review'), false);
});

test('manifest drift, missing records, retirement and a forged baseline cannot authorize a role', t => {
  const f = fixture(t);
  const digest = hash(f.templates.review);
  const review = { owned: true, sha256: digest, templateSha256: digest };
  const state = profiles => ({ version: 1, release: 'fixture', profiles });
  put(f.state, state({ review }));
  assert.equal(f.allowed('review'), true);
  for (const data of ['{', state({}), state({ review: { ...review, retired: true } }),
    state({ review: { ...review, sha256: '0'.repeat(64) } }), state({ review: { ...review, templateSha256: '0'.repeat(64) } })]) {
    put(f.state, data);
    assert.equal(f.allowed('review'), false);
  }
  const modified = f.templates.review + 'extra instructions';
  put(f.file('review'), modified);
  put(f.state, state({ review: { ...review, sha256: hash(modified) } }));
  assert.equal(f.allowed('review'), false);
});

test('rechecks case-insensitive aliases, filenames and overrides across all layers on subsequent calls', t => {
  const f = fixture(t);
  for (const dir of [join(f.agent, 'agents'), join(f.cwd, '.agents', 'agents'), join(f.cwd, '.pi', 'agents')]) {
    const alias = join(dir, 'helper.md');
    put(alias, '---\nname: helper\ntools: read, bash\n---\n');
    assert.equal(f.allowed('review'), true);
    put(alias, '---\nname: ReVieW\ntools: read, bash\n---\n');
    assert.equal(f.allowed('review'), false);
    put(alias, '---\nname: PLAN\nenabled: false\n---\n');
    assert.equal(f.allowed('plan'), false);
    rmSync(alias);
    if (dir.startsWith(f.cwd)) {
      const path = join(dir, 'research.md');
      put(path, f.templates.research);
      assert.equal(f.allowed('research'), false);
      put(path, '---\nname: helper\n---\n');
      assert.equal(f.allowed('research'), false);
      rmSync(path);
    }
  }
});

test('rejects ambiguous YAML even when ordinary diagnostics skip the alias, without affecting their cache', t => {
  const f = fixture(t);
  const path = join(f.cwd, '.pi', 'agents', 'other.md');
  const ordinary = () => roleOverridden(f.agent, f.cwd, true, 'plan');
  put(path, '---\n  name: plan\n  tools: all\n---\n');
  assert.equal(ordinary(), false);
  assert.equal(f.allowed('plan'), false);
  assert.equal(ordinary(), false);
  for (const header of ['name: plan # alias', 'name: "pl\\u0061n"', '"name": plan', 'name: >-\n  plan',
    'name: &id plan', '{name: plan}', 'name: other\nname: plan', 'name: other\n  ---\n  name: plan',
    'name: helper\ntools: [read', 'description: |\n  test\nname: plan']) {
    put(path, `---\n${header}\n---\n`);
    assert.equal(f.allowed('plan'), false, header);
  }
  put(path, Buffer.from([0xff]));
  assert.equal(f.allowed('plan'), false);
  rmSync(path);
  symlinkSync(f.file('review'), path);
  assert.equal(f.allowed('plan'), false);
  rmSync(path);
  assert.equal(f.allowed('plan'), true);
  linkSync(f.file('review'), join(f.cwd, 'linked.md'));
  assert.equal(f.allowed('review'), false);
});

test('fails closed without touching cwd when trust is missing, denied, asynchronous or throws', t => {
  const f = fixture(t);
  let accesses = 0;
  for (const isProjectTrusted of [undefined, () => false, () => 'true', async () => true, async () => { throw Error(); }, () => { throw Error(); }]) {
    const ctx = { isProjectTrusted, get cwd() { accesses++; return f.cwd; } };
    for (const role of roles) assert.equal(discussionRoleAllowed(f.agent, ctx, role), false);
  }
  assert.equal(accesses, 0);
  assert.equal(discussionRoleAllowed(f.agent, { isProjectTrusted: () => true }, 'review'), false);
  assert.equal(discussionRoleAllowed('', f.ctx, 'review'), false);
});
