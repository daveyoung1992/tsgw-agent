import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog, readTemplates, renderProfiles } from './agents.js';
import { parseToolkit } from './config.js';

const MAX_FILE = 1024 * 1024, MAX_ENTRIES = 128, MAX_TOTAL = 2 * 1024 * 1024, MAX_STATE = 64;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, SAFE_RE = /^[a-z][a-z0-9_.-]{0,63}$/i;
const SECRET_RE = /^(?:sk[-_]|api[-_]?key[-_]|token[-_]|secret[-_]|gh[pousr]_|github_pat_|xox[baprs]-|akia|eyj)/i;
const RO = ['read', 'grep', 'find', 'ls'], ALL = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'];
const ORDER = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'powershell'];
const BUILTINS = { explore: { tools: RO }, plan: { tools: RO }, 'general-purpose': { tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] } };
const sha = b => createHash('sha256').update(b).digest('hex'), textSha = t => createHash('sha256').update(t, 'utf8').digest('hex');
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const safe = v => typeof v === 'string' && SAFE_RE.test(v) && !v.includes('..') && !SECRET_RE.test(v) && !/[a-z0-9]{24}/i.test(v);
const label = v => safe(v) ? v : '<redacted>', sig = s => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

function lstat(path) {
  try { return lstatSync(path, { bigint: true }); } catch (e) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? null : { error: e?.code || 'unreadable' }; }
}
// Check every component below base; never follow symlinks.
function locate(base, parts, kind = 'file') {
  if (typeof base !== 'string' || !base) return { status: 'anomaly', reason: 'invalid-path' };
  let path = resolve(base), st = lstat(path);
  if (!st) return { status: 'missing' };
  if (st.error || st.isSymbolicLink() || !st.isDirectory()) return { status: 'anomaly', reason: st.error ? 'unreadable' : st.isSymbolicLink() ? 'symlink' : 'not-directory' };
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i], last = i === parts.length - 1;
    if (typeof part !== 'string' || !part || part === '.' || part === '..' || /[\\/\0]/.test(part)) return { status: 'anomaly', reason: 'invalid-path' };
    path = join(path, part); st = lstat(path);
    if (!st) return { status: 'missing' };
    if (st.error || st.isSymbolicLink()) return { status: 'anomaly', reason: st.error ? 'unreadable' : 'symlink' };
    if (last && kind === 'file') return st.isFile() ? { status: 'ok', path, stat: st } : { status: 'anomaly', reason: 'not-file' };
    if (!st.isDirectory()) return { status: 'anomaly', reason: 'not-directory' };
    if (last) return { status: 'ok', path, stat: st };
  }
  return kind === 'dir' ? { status: 'ok', path, stat: st } : { status: 'anomaly', reason: 'invalid-path' };
}
function readBytes(base, parts, max = MAX_FILE) {
  const found = locate(base, parts, 'file');
  if (found.status === 'missing') return { status: 'missing' };
  if (found.status === 'anomaly') return { status: 'invalid', reason: found.reason };
  if (found.stat.size > BigInt(max)) return { status: 'invalid', reason: 'oversized' };
  let fd;
  try {
    fd = openSync(found.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== found.stat.dev || st.ino !== found.stat.ino || st.size > BigInt(max)) return { status: 'invalid', reason: 'changed' };
    const size = Number(st.size), buf = Buffer.alloc(size + 1); let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, null); if (!n) break; off += n; }
    if (off !== size) return { status: 'invalid', reason: 'changed' };
    const data = buf.subarray(0, size);
    return { status: 'present', bytes: data, sha256: sha(data), stamp: sig(st), links: st.nlink };
  } catch (e) { return { status: 'invalid', reason: e?.code === 'ELOOP' ? 'symlink' : 'unreadable' }; } finally { if (fd !== undefined) closeSync(fd); }
}
const decode = (bytes, preserveBom = false) => { try { const t = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom }).decode(bytes); return t.includes('\0') ? null : t; } catch { return null; } };
function readJson(base, parts, strict = false) {
  const file = readBytes(base, parts);
  if (file.status === 'missing') return { status: 'missing' };
  if (file.status !== 'present') return { status: 'invalid', reason: file.reason || file.status, stamp: file.stamp };
  try { const text = decode(file.bytes, strict); if (text === null) throw Error(); const value = JSON.parse(text);
    return record(value) ? { status: 'present', value, stamp: file.stamp } : { status: 'invalid', reason: 'not-object', stamp: file.stamp };
  } catch { return { status: 'invalid', reason: 'invalid-json', stamp: file.stamp }; }
}
function scalar(raw) {
  const v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  if (v === 'true') return true; if (v === 'false') return false; if (v === 'null' || v === '~') return null;
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map(x => scalar(x.trim())).filter(x => x !== '') : v;
}
function frontmatter(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!/^---[ \t]*(?:\r\n|\n|\r)/.test(body)) return /^---/.test(body) ? { status: 'invalid', data: {} } : { status: 'present', data: {} };
  const lines = body.split(/\r\n|\n|\r/), end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end < 0) return { status: 'invalid', data: {} };
  const data = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i]; if (!line.trim() || line.trimStart().startsWith('#') || /^[ \t]/.test(line)) continue;
    const m = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!m || Object.hasOwn(data, m[1])) return { status: 'invalid', data: {} };
    data[m[1]] = scalar(m[2]);
  }
  return { status: 'present', data };
}
const tokens = v => Array.isArray(v) ? v.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean) : typeof v === 'string' ? v.split(',').map(x => x.trim()).filter(Boolean) : [];
const truth = (v, fb = false) => typeof v === 'string' && ['none', 'false'].includes(v.trim().toLowerCase()) ? false : typeof v === 'boolean' ? v : Array.isArray(v) || typeof v === 'string' || fb;
function permissions(data, fallbackName) {
  const raw = tokens(data.tools); let tools, defaultTools = false, wildcard = false;
  if (!raw.length) { tools = [...ALL]; defaultTools = true; } else if (raw.some(x => x.toLowerCase() === 'none')) tools = [];
  else if (raw.some(x => x === '*' || x.toLowerCase() === 'all')) { tools = [...ALL]; wildcard = true; }
  else tools = [...new Set(raw.map(x => x.toLowerCase()).filter(x => ALL.includes(x)))];
  let skillsList, skillsAll = false;
  if (Array.isArray(data.skills)) skillsList = [...new Set(tokens(data.skills))];
  else if (typeof data.skills === 'string') { const low = data.skills.trim().toLowerCase(); if (low === 'all' || low === 'true') skillsAll = true; else if (!['none', 'false'].includes(low) && tokens(data.skills).length) skillsList = [...new Set(tokens(data.skills))]; }
  else if (data.skills === true) skillsAll = true;
  const ext = raw.filter(x => x.toLowerCase().startsWith('ext:')).length, cm = data.codemode;
  return { enabled: typeof data.enabled === 'boolean' ? data.enabled : true, tools, defaultTools, wildcard, skillsList, skillsAll, ext,
    loadSkills: truth(data.load_skills ?? data.skills, false), loadExtensions: truth(data.load_extensions ?? data.extensions, ext > 0) || ext > 0,
    codemode: cm === 'on' || cm === true ? 'on' : cm === 'inherit' ? 'inherit' : 'off', mcp: data.mcp === 'on' || data.mcp === true ? 'on' : 'off',
    inherit: typeof data.inherit_context === 'boolean' ? data.inherit_context : false, modelSet: typeof data.model === 'string' && data.model.trim().length > 0 };
}
const parsePerms = (text, name) => { const fm = frontmatter(text); return fm.status === 'present' ? { status: 'ok', perms: permissions(fm.data, name) } : { status: 'invalid' }; };
const displayTools = l => [...ORDER.filter(t => l.includes(t)), ...l.filter(t => !ORDER.includes(t)).sort()].join(',') || 'none';
const displayNames = l => l.map(label).join(',') || 'none';
const displaySkills = p => !p ? 'unparsed' : p.skillsAll ? 'all(unrestricted)' : p.skillsList?.length ? displayNames(p.skillsList) + (p.loadSkills ? ' (load_skills on)' : '') : p.loadSkills ? 'none/unrestricted (load_skills on)' : 'none';
function risks(role, p) {
  const out = [], limit = Object.hasOwn(catalog, role) ? catalog[role] : BUILTINS[role] || null;
  if (limit) {
    const extra = p.tools.filter(t => !limit.tools.includes(t)), missing = limit.tools.filter(t => !p.tools.includes(t)), xSkills = (p.skillsList || []).filter(s => !(limit.skills || []).includes(s));
    if (extra.length) out.push('extra-tools:' + displayTools(extra)); if (missing.length) out.push('missing-tools:' + displayTools(missing));
    if (xSkills.length) out.push('extra-skills:' + displayNames(xSkills)); if (p.loadSkills && !p.skillsList?.length) out.push('skills-unrestricted');
  }
  if (p.defaultTools) out.push('tools-default-all'); if (p.wildcard) out.push('tools-wildcard'); if (p.skillsAll) out.push('skills-all');
  if (p.loadExtensions || p.ext) out.push('extensions-enabled'); if (p.mcp === 'on') out.push('mcp-on');
  if (p.codemode !== 'off') out.push('codemode-' + p.codemode); if (p.inherit) out.push('inherits-context'); if (p.modelSet) out.push('model-set');
  return out;
}
function comparePerms(a, t) {
  const out = [], extra = a.tools.filter(x => !t.tools.includes(x)), missing = t.tools.filter(x => !a.tools.includes(x));
  if (a.enabled !== t.enabled) out.push('enabled-diff'); if (extra.length) out.push('extra-tools:' + displayTools(extra));
  if (missing.length) out.push('missing-tools:' + displayTools(missing)); if (a.loadSkills !== t.loadSkills) out.push('load-skills-diff');
  if (a.loadExtensions !== t.loadExtensions) out.push('load-extensions-diff'); if (a.mcp !== t.mcp) out.push('mcp-diff');
  if (a.codemode !== t.codemode) out.push('codemode-diff'); if (a.inherit !== t.inherit) out.push('inherit-context-diff');
  if (a.modelSet !== t.modelSet) out.push('model-diff');
  return out;
}
// Pi Web uses js-yaml, falls back to the filename on invalid metadata, and
// defaults missing tools to writable ones. Only let diagnostics identify names
// in a flat, unambiguous subset. Even an unrelated file can declare an alias.
// Permission grants below additionally require the entire compiled file hash.
function simpleProfileHeader(text) {
  if (text.startsWith('\uFEFF')) return false; // decode already removed one BOM
  if (!text.startsWith('---')) return true;
  const lines = text.split(/\r\n|\n|\r/);
  if (lines[0] !== '---') return false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') return i > 1;
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*: [\p{L}\p{N}][\p{L}\p{N} _.,/()，。、（）-]*$/u.test(lines[i])) return false;
  }
  return false;
}
const scans = new Map();
function scanRoles(base, parts, { fresh, discussion }) {
  const dir = locate(base, parts, 'dir');
  if (dir.status === 'missing') return { status: 'missing', entries: [], uncertain: false };
  if (dir.status === 'anomaly') return { status: 'anomaly', reason: dir.reason, entries: [], uncertain: true };
  const key = resolve(base) + '\0' + parts.join('/'), cached = scans.get(key);
  // An in-place edit changes the file stamp but may leave the directory unchanged.
  if (!discussion && !fresh && cached?.sig === sig(dir.stat) && !cached.value.uncertain &&
      cached.value.entries.every(e => {
        const st = lstat(join(dir.path, e.name));
        return st && !st.error && st.isFile() && sig(st) === e.stamp;
      })) return cached.value;
  let dirents; try { dirents = readdirSync(dir.path, { withFileTypes: true }); } catch { return { status: 'anomaly', reason: 'unreadable', entries: [], uncertain: true }; }
  if (dirents.length > MAX_ENTRIES) return { status: 'anomaly', reason: 'entry-limit', entries: [], uncertain: true };
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const result = { status: 'present', entries: [], uncertain: false, redacted: 0 }; let total = 0;
  for (const entry of dirents) {
    if (!entry.name.endsWith('.md')) continue;
    const baseName = entry.name.slice(0, -3), fileLower = entry.name.toLowerCase();
    const bad = status => { result.entries.push({ name: entry.name, fileLower, status, perms: null }); if (!safe(baseName)) result.redacted++; result.uncertain = true; };
    if (entry.isSymbolicLink()) { bad('symlink'); continue; } if (entry.isDirectory()) continue;
    if (!entry.isFile()) { bad('not-file'); continue; }
    const file = readBytes(dir.path, [entry.name]);
    if (file.status !== 'present') { bad(file.reason || 'unreadable'); continue; }
    if (discussion && file.links !== 1n) { bad('hardlink'); continue; }
    total += file.bytes.length; if (total > MAX_TOTAL) { result.status = 'anomaly'; result.reason = 'size-limit'; result.uncertain = true; break; }
    const text = decode(file.bytes);
    if (text === null || (discussion && !simpleProfileHeader(text))) { bad('unparsed'); continue; }
    const fm = frontmatter(text);
    if (fm.status === 'invalid') { bad('unparsed'); continue; }
    const declared = typeof fm.data.name === 'string' && fm.data.name.trim() ? fm.data.name.trim() : baseName;
    if (!NAME_RE.test(declared)) { bad('name-invalid'); continue; }
    result.entries.push({ name: entry.name, fileLower, status: 'ok', declared, declaredLower: declared.toLowerCase(), perms: permissions(fm.data, declared), stamp: file.stamp, sha256: file.sha256 });
  }
  if (discussion) return result; // never share authorization scans with ordinary diagnostics
  if (scans.size >= 32) scans.delete(scans.keys().next().value);
  scans.set(key, { sig: sig(dir.stat), value: result });
  return result;
}
let templatesCache;
function templates() {
  try { const value = readTemplates(); if (!record(value)) throw Error(); const hashes = {};
    for (const role of Object.keys(catalog)) { if (typeof value[role] !== 'string') throw Error(); hashes[role] = textSha(value[role]); }
    return { status: 'present', value, hashes };
  } catch { return { status: 'invalid', reason: 'templates' }; }
}
function loadState(home, discussion = false) {
  const r = readJson(home, ['.local', 'share', 'pi-agent-router', 'agents-state.json'], discussion);
  if (r.status === 'missing') return { status: 'missing' };
  if (r.status !== 'present') return { status: 'invalid', reason: r.reason };
  const v = r.value;
  if (v.version !== 1 || !Object.hasOwn(v, 'release') || !(typeof v.release === 'string' || v.release === null) || (typeof v.release === 'string' && v.release.length > 256) || !record(v.profiles) || Object.keys(v.profiles).length > MAX_STATE) return { status: 'invalid', reason: 'format' };
  const profiles = {};
  for (const [role, e] of Object.entries(v.profiles)) {
    if (!safe(role) || !record(e) || typeof e.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.sha256) || typeof e.templateSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.templateSha256) || typeof e.owned !== 'boolean') return { status: 'invalid', reason: 'format' };
    profiles[role] = { sha256: e.sha256, templateSha256: e.templateSha256, owned: e.owned, retired: e.retired };
  }
  return { status: 'present', value: { profiles } };
}
function loadSettings(agentDir, discussion = false) {
  const r = readJson(agentDir, ['agents', 'settings.json'], discussion);
  if (r.status === 'missing') return { status: 'missing', enabled: false, disabled: [] };
  if (r.status !== 'present') return { status: 'invalid', reason: r.reason, enabled: false, disabled: [] };
  const v = r.value, has = Object.hasOwn(v, 'builtInEnabled'), legacy = Object.hasOwn(v, 'enabled'), raw = has ? v.builtInEnabled : v.enabled;
  // The host switch has no legacy alias. Keep the historical display logic for doctor.
  const invalid = discussion ? !has || typeof v.builtInEnabled !== 'boolean' ||
    (v.disabledBuiltIns !== undefined && (!Array.isArray(v.disabledBuiltIns) || v.disabledBuiltIns.some(x => typeof x !== 'string')))
    : (has && typeof v.builtInEnabled !== 'boolean') || (!has && legacy && typeof v.enabled !== 'boolean');
  const disabled = Array.isArray(v.disabledBuiltIns) ? [...new Set(v.disabledBuiltIns.filter(x => typeof x === 'string' && safe(x.trim())).map(x => x.trim()))] : [];
  return invalid ? { status: 'invalid', reason: 'invalid-switch', enabled: false, disabled } : { status: 'present', enabled: raw === true, disabled };
}
function loadRouter(agentDir) {
  const r = readJson(agentDir, ['agent-router.json']);
  if (r.status === 'missing') return { status: 'missing' };
  if (r.status !== 'present') return { status: 'invalid', reason: r.reason };
  const v = r.value;
  if (v.enabled !== true) return { status: 'disabled' };
  if (v.version === 2) return record(v.roles) ? { status: 'present', version: 2, roles: v.roles } : { status: 'invalid' };
  return v.version === undefined || v.version === 1 ? { status: 'present', version: 1 } : { status: 'invalid' };
}
const homeFor = agentDir => { const abs = resolve(agentDir); return basename(abs) === 'agent' && basename(dirname(abs)) === '.pi' ? dirname(dirname(abs)) : process.env.HOME ? resolve(process.env.HOME) : homedir(); };
function build(agentDir, cwd, trusted, options = {}) {
  const { discussion } = options;
  const agent = resolve(agentDir), cfg = readJson(agent, ['pi-toolkit.json'], discussion);
  const config = cfg.status === 'missing' ? { status: 'present', value: {}, missing: true } : cfg;
  const tpl = discussion ? templates() : (templatesCache ??= templates());
  let desired;
  if (config.status !== 'present') desired = { status: 'invalid', field: 'pi-toolkit.json' };
  else if (tpl.status !== 'present') desired = { status: 'invalid', field: 'templates' };
  else try {
    const out = renderProfiles(config.value, tpl.value);
    if (!record(out) || !record(out.profiles) || !record(out.enabled)) throw Error('config');
    const profiles = {}, hashes = {}, enabled = {};
    for (const role of Object.keys(catalog)) {
      if (typeof out.profiles[role] !== 'string' || typeof out.enabled[role] !== 'boolean') throw Error('config');
      profiles[role] = out.profiles[role]; hashes[role] = textSha(out.profiles[role]); enabled[role] = out.enabled[role];
    }
    desired = { status: 'present', profiles, hashes, enabled };
  } catch (e) { const field = String(e?.message || '').split(' · ')[0];
    desired = { status: 'invalid', field: /^(?:agents(?:\.[a-z0-9_-]+)*|schemaVersion|config|templates(?:\.[a-z0-9_-]+)?|template\.[a-z0-9_-]+)$/.test(field) ? field : 'pi-toolkit.json' }; }
  const scan = (base, parts) => scanRoles(base, parts, options);
  const globalLayer = scan(agent, ['agents']); let workspace = null, project = null;
  if (trusted) {
    const cwdDir = typeof cwd === 'string' && cwd ? locate(cwd, [], 'dir') : { status: 'anomaly', reason: 'invalid-cwd' };
    if (cwdDir.status !== 'ok') { const a = { status: 'anomaly', reason: cwdDir.reason || cwdDir.status, entries: [], uncertain: true }; workspace = project = a; }
    else { workspace = scan(cwd, ['.agents', 'agents']); project = scan(cwd, ['.pi', 'agents']); }
  }
  return { agent, cwd, trusted, config, configMissing: cfg.status === 'missing', templates: tpl, desired, state: loadState(homeFor(agent), discussion), globalLayer, workspace, project };
}
function roleFile(agent, name) {
  const raw = readBytes(agent, ['agents', `${name}.md`]);
  if (raw.status === 'missing') return { status: 'missing', sha256: null, perms: null };
  if (raw.status !== 'present') return { status: raw.reason || 'unreadable', sha256: null, perms: null };
  const text = decode(raw.bytes);
  if (text === null) return { status: 'unparsed', sha256: raw.sha256, perms: null };
  const p = parsePerms(text, name);
  return { status: p.status === 'ok' ? 'present' : 'unparsed', sha256: raw.sha256, perms: p.perms || null };
}
function analyze(ctx, requested) {
  const lower = requested.toLowerCase(), role = Object.hasOwn(catalog, requested) ? requested : Object.hasOwn(catalog, lower) ? lower : null;
  const builtin = Object.hasOwn(BUILTINS, lower) ? lower : null, fileName = role || builtin || requested, reasons = [];
  const add = r => { if (!reasons.includes(r)) reasons.push(r); };
  if (ctx.config.status !== 'present') add('config-invalid'); if (ctx.templates.status !== 'present') add('templates-invalid');
  if (ctx.desired.status !== 'present' && ctx.config.status === 'present') add('target-invalid'); if (ctx.state.status === 'invalid') add('state-invalid');
  const target = role && ctx.desired.status === 'present' ? (() => { const p = parsePerms(ctx.desired.profiles[role], role); return { sha256: ctx.desired.hashes[role], enabled: ctx.desired.enabled[role], perms: p.status === 'ok' ? p.perms : null }; })() : null;
  const templateSha = role && ctx.templates.status === 'present' ? ctx.templates.hashes[role] : null;
  let workspaceMatches = [], projectMatches = [];
  if (ctx.trusted) for (const [scope, layer] of [['workspace', ctx.workspace], ['project', ctx.project]]) {
    if (!layer) continue;
    if (layer.status === 'anomaly' || layer.uncertain) add(`${scope}-anomaly`);
    const matches = (layer.entries || []).filter(e => e.fileLower === `${lower}.md` || e.declaredLower === lower);
    if (matches.length) { add(`${scope}-override`); if (matches.length > 1) add(`${scope}-duplicate`); if (matches.some(e => e.status !== 'ok')) add(`${scope}-anomaly`); if (scope === 'project') projectMatches = matches; else workspaceMatches = matches; }
  }
  const expected = `${fileName}.md`, globalFile = NAME_RE.test(fileName) ? roleFile(ctx.agent, fileName) : { status: 'missing', sha256: null, perms: null };
  if (ctx.globalLayer.status === 'anomaly' || ctx.globalLayer.uncertain) add('global-anomaly');
  const matches = (ctx.globalLayer.entries || []).filter(e => e.name === expected || e.fileLower === expected.toLowerCase() || e.declaredLower === lower);
  const aliases = matches.filter(e => e.name !== expected);
  if (aliases.length) add('global-alias');
  if (globalFile.status === 'unparsed' || (globalFile.status !== 'present' && globalFile.status !== 'missing')) add('global-' + globalFile.status);
  if (role) {
    if (globalFile.status === 'present' || globalFile.status === 'unparsed') {
      if (target) { if (globalFile.sha256 !== target.sha256) add('user-modified'); else if (ctx.state.status === 'present') { const e = ctx.state.value.profiles[role]; if (e) { if (e.sha256 !== target.sha256) add('state-drift'); if (templateSha && e.templateSha256 !== templateSha) add('state-template-drift'); } } }
    } else if (globalFile.status === 'missing' && ctx.state.status === 'present' && Object.hasOwn(ctx.state.value.profiles, role)) add('managed-missing');
  } else if (builtin && (globalFile.status === 'present' || globalFile.status === 'unparsed' || aliases.length)) add('global-overrides-builtin');
  let source = 'missing', perms = null;
  if (projectMatches.length) { source = 'project'; perms = (projectMatches.find(e => e.status === 'ok') || projectMatches[0]).perms || null; }
  else if (workspaceMatches.length) { source = 'workspace'; perms = (workspaceMatches.find(e => e.status === 'ok') || workspaceMatches[0]).perms || null; }
  else if (globalFile.status === 'present' || globalFile.status === 'unparsed') { source = 'global'; perms = globalFile.perms; }
  else if (matches.some(e => e.status === 'ok')) { source = 'global'; perms = matches.find(e => e.status === 'ok').perms; }
  else if (builtin) { source = 'builtin'; perms = permissions({ tools: BUILTINS[builtin].tools }, builtin); }
  return { name: requested, role, builtin, target, templateSha, reasons, overridden: reasons.length > 0 || perms?.enabled===false, globalFile, aliases, workspaceMatches, projectMatches, source, perms, stateEntry: ctx.state.status === 'present' && role ? (ctx.state.value.profiles[role] || null) : null };
}
function layerRows(layer) {
  const rows = []; let redacted = layer?.redacted || 0;
  for (const e of layer?.entries || []) { const name = e.declared || e.name.slice(0, -3); if (!safe(name)) { redacted++; continue; } rows.push({ name, entry: e, lower: e.declaredLower || e.name.slice(0, -3).toLowerCase() }); }
  rows.sort((a, b) => a.name.localeCompare(b.name)); return { rows, redacted };
}
function skillSources(ctx, skill) {
  const defs = [['package', fileURLToPath(new URL('../../', import.meta.url)), ['skills', skill, 'SKILL.md']], ['user', ctx.agent, ['skills', skill, 'SKILL.md']], ['shared', homeFor(ctx.agent), ['.agents', 'skills', skill, 'SKILL.md']]];
  if (ctx.trusted && typeof ctx.cwd === 'string' && ctx.cwd) defs.push(['workspace-pi', ctx.cwd, ['.pi', 'skills', skill, 'SKILL.md']], ['workspace-shared', ctx.cwd, ['.agents', 'skills', skill, 'SKILL.md']]);
  return defs.map(([name, base, parts]) => { const f = locate(base, parts, 'file'); return { name, state: f.status === 'ok' ? 'present' : f.status === 'anomaly' ? (f.reason === 'symlink' ? 'symlink' : 'anomaly') : null }; }).filter(x => x.state);
}
function routing(ctx, role, a) {
  if (ctx.desired.status === 'present' && ctx.desired.enabled[role] === false) return 'disabled';
  if (a.overridden) return 'skipped-override';
  if (!a.perms || !a.perms.enabled || ctx.settings.enabled !== true) return 'unavailable';
  const r = ctx.router; if (!r || r.status === 'missing') return 'unconfigured';
  if (r.status === 'invalid') return 'router-invalid'; if (r.status === 'disabled') return 'disabled';
  return r.version === 2 && Object.hasOwn(r.roles, catalog[role].routing) ? 'ready' : 'unconfigured';
}
const switchLabel = s => s.status === 'missing' ? '关闭 (missing/default)' : s.status === 'invalid' ? `未知 (${s.reason}，保守按关闭)` : s.enabled ? '启用' : '关闭';
const builtinOn = (s, name) => s.status === 'present' && s.enabled && !s.disabled.some(x => x.toLowerCase() === name.toLowerCase());
function agentInfo(pi) {
  try { const tools = pi?.getAllTools?.(), active = pi?.getActiveTools?.(); return Array.isArray(tools) && Array.isArray(active) ? { known: true, active: active.includes('Agent'), tool: tools.some(t => t?.name === 'Agent') } : { known: false }; } catch { return { known: false }; }
}
const agentLabel = a => a.known ? (a.tool ? (a.active ? '存在且启用' : '存在但未启用') : '未发现') : '未验证';

function overview(ctx, pi) {
  const lines = ['pi-agent-router 角色总览 · 只读（文件推算；宿主最终目录与运行时未验证）', `宿主总开关：${switchLabel(ctx.settings)}`, `Agent 工具：${agentLabel(agentInfo(pi))}`, '内置角色（宿主管理，与项目权限分开报告）：'];
  for (const name of Object.keys(BUILTINS)) lines.push(`  ${name} · ${builtinOn(ctx.settings, name) ? '启用' : '停用'} · 权限 ${displayTools(BUILTINS[name].tools)}（宿主）`);
  for (const {name,entry,lower} of layerRows(ctx.globalLayer).rows) {
    if (Object.hasOwn(catalog,lower)) continue;
    lines.push('  global/'+name+' · '+(Object.hasOwn(BUILTINS,lower)?'覆盖内置':'用户自定义')+
      ' · '+(entry.perms ? (entry.perms.enabled?'启用':'停用')+' · 工具 '+displayTools(entry.perms.tools) : '未知'));
  }
  lines.push('套件角色（受管清单 v1）：');
  for (const role of Object.keys(catalog)) {
    const a = analyze(ctx, role), p = a.perms || a.target?.perms || null, actual = a.perms ? a.perms.enabled : a.source === 'missing' ? false : null;
    lines.push(`  ${role} · 来源 ${a.source} · 期望 ${a.target ? (a.target.enabled ? '启用' : '停用') : '无效'} · 实际 ${actual === null ? '未知' : actual ? '启用' : '停用'} · 工具 ${p ? displayTools(p.tools) : '未知'} · 技能 ${displaySkills(p)} · 版本 v${catalog[role].version} · 路由 ${catalog[role].routing}(${routing(ctx, role, a)})${a.overridden ? ' · 覆盖/异常 ' + a.reasons.join(',') : ''}`);
  }
  lines.push('项目/工作区角色（与内置权限分开；仅受信工作区读取）：');
  if (!ctx.trusted) lines.push('  工作区未信任：未读取项目角色、技能与权限（未验证）');
  else for (const [scope, layer] of [['workspace', ctx.workspace], ['project', ctx.project]]) {
    if (!layer) continue;
    if (layer.status === 'anomaly') { lines.push(`  ${scope}：来源异常 (${layer.reason})，保守跳过`); continue; }
    if (layer.uncertain) lines.push(`  ${scope}：存在无法解析或来源异常项，保守跳过`);
    const { rows, redacted } = layerRows(layer); if (!rows.length && !redacted) lines.push(`  ${scope}：无角色`);
    for (const { name, entry, lower } of rows) { const known = Object.hasOwn(catalog, lower) || Object.hasOwn(BUILTINS, lower), diffs = entry.status === 'ok' ? risks(known ? lower : null, entry.perms) : [];
      lines.push(`  ${scope}/${name} · ${entry.status === 'ok' ? (entry.perms.enabled ? '启用' : '停用') : entry.status} · ${known ? '同名覆盖' : '自定义角色'} · 工具 ${entry.perms ? displayTools(entry.perms.tools) : '未知'} · 技能 ${displaySkills(entry.perms)}${diffs.length ? ' · 权限差异 ' + diffs.join(',') : ' · 权限未超出上限'}`); }
    if (redacted) lines.push(`  ${scope}：另有 ${redacted} 项名称已脱敏`);
  }
  return { text: lines.join('\n'), level: 'info' };
}

function doctor(ctx, pi) {
  const issues = [], lines = ['pi-agent-router 角色 Doctor · 只读（推算；宿主最终角色与真实子会话权限未验证）', '不调用推理或外部服务，不读取凭据，不输出角色正文或项目内容', `宿主总开关：${switchLabel(ctx.settings)}`];
  if (ctx.settings.status === 'missing') issues.push('宿主总开关缺失（agents/settings.json，默认关闭）');
  if (ctx.settings.status === 'invalid') issues.push(`宿主总开关异常 (${ctx.settings.reason})`);
  if (ctx.settings.status === 'present' && !ctx.settings.enabled) issues.push('宿主内置角色总开关关闭');
  const agent = agentInfo(pi); lines.push(`Agent 工具：${agentLabel(agent)}`); if (agent.known && (!agent.tool || !agent.active)) issues.push('Agent 工具不可用或未启用');
  lines.push('内置角色与权限（宿主管理，单独报告，不与项目权限合并）：');
  for (const name of Object.keys(BUILTINS)) { const on = builtinOn(ctx.settings, name); lines.push(`  ${name} · ${on ? '启用' : '停用'} · 权限 ${displayTools(BUILTINS[name].tools)}（宿主）`); if (!on) issues.push(`内置角色停用：${name}`); }
  if (ctx.config.status !== 'present') issues.push(`配置异常：pi-toolkit.json${ctx.config.reason && /^[a-z-]+$/.test(ctx.config.reason) ? ' (' + ctx.config.reason + ')' : ''}`);
  else if (ctx.desired.status !== 'present') issues.push(`配置/模板无效：${ctx.desired.field === 'templates' ? 'profiles/*.md' : ctx.desired.field}`);
  else lines.push(ctx.configMissing ? '配置：pi-toolkit.json 缺失（使用默认模板）' : '配置：pi-toolkit.json 有效');
  if (ctx.state.status === 'missing') lines.push('受管清单：缺失（未建立基线；同内容文件只复用）');
  else if (ctx.state.status === 'invalid') issues.push(`受管清单异常：agents-state.json (${ctx.state.reason})`);
  else lines.push(`受管清单：已记录 ${Object.keys(ctx.state.value.profiles).length} 个角色`);
  const analyses = new Map(); lines.push('套件角色检查：');
  for (const role of Object.keys(catalog)) {
    const a = analyze(ctx, role); analyses.set(role, a); const d = a.globalFile;
    if (d.status === 'missing') { issues.push(`缺项：${role} 全局文件缺失`); lines.push(`  ${role} · 全局缺失`); }
    else if (d.status === 'present') lines.push(`  ${role} · 全局存在${a.overridden ? ' · 需核对' : ' · 与期望一致'}`);
    else { issues.push(`来源异常：${role} 全局文件 ${d.status}`); lines.push(`  ${role} · 全局来源异常 (${d.status})`); }
    for (const [reason, text] of [['user-modified', '本地修改/漂移'], ['managed-missing', '受管文件缺失'], ['state-drift', '受管清单不一致'], ['state-template-drift', '受管清单模板不一致'], ['global-alias', '同名/别名来源异常'], ['global-anomaly', '全局来源异常']]) if (a.reasons.includes(reason)) issues.push(`${text}：${role}`);
  }
  lines.push('同名覆盖与项目角色：');
  if (!ctx.trusted) lines.push('  工作区未信任：未读取项目/工作区角色（未验证）');
  else for (const [scope, layer] of [['workspace', ctx.workspace], ['project', ctx.project]]) {
    if (!layer || layer.status === 'missing') continue;
    if (layer.status === 'anomaly') { issues.push(`${scope} 来源异常 (${layer.reason})`); lines.push(`  ${scope}：来源异常 (${layer.reason})`); continue; }
    if (layer.uncertain) { issues.push(`${scope} 存在无法解析或来源异常项`); lines.push(`  ${scope}：存在无法解析或来源异常项`); }
    const { rows, redacted } = layerRows(layer); if (!rows.length && !redacted) lines.push(`  ${scope}：无角色`);
    for (const { name, entry, lower } of rows) { const over = Object.hasOwn(catalog, lower) || Object.hasOwn(BUILTINS, lower); if (over) issues.push(`同名覆盖：${scope}/${name}`); lines.push(`  ${scope}/${name} · ${over ? '同名覆盖' : '自定义角色'} · ${entry.status === 'ok' ? '可解析' : entry.status}`); }
    if (redacted) lines.push(`  ${scope}：另有 ${redacted} 项名称已脱敏`);
  }
  lines.push('权限差异：', '  内置权限（宿主管理）：见上方内置角色，不并入项目权限');
  for (const role of Object.keys(catalog)) {
    const a = analyses.get(role);
    if (a.target?.perms) { const f = risks(role, a.target.perms); if (f.length) issues.push(`权限差异：${role} 期望 ${f.join(',')}`); }
    if (a.globalFile.status === 'present' && a.globalFile.perms) { const all = [...new Set([...risks(role, a.globalFile.perms), ...(a.target?.perms ? comparePerms(a.globalFile.perms, a.target.perms) : [])])]; if (all.length) { issues.push(`权限差异：${role} 全局 ${all.join(',')}`); lines.push(`  global/${role}：${all.join(',')}`); } }
  }
  lines.push('  项目权限（单独核对，不覆盖内置报告）：');
  if (!ctx.trusted) lines.push('    未读取（工作区未信任），未验证');
  else {
    let any = false;
    for (const [scope, layer] of [['workspace', ctx.workspace], ['project', ctx.project]]) {
      if (!layer || layer.status === 'anomaly') continue;
      for (const { name, entry, lower } of layerRows(layer).rows) {
        any = true;
        if (entry.status !== 'ok' || !entry.perms) { issues.push(`项目权限异常：${scope}/${name} 无法解析`); lines.push(`    ${scope}/${name}：无法解析，保守跳过`); continue; }
        const known = Object.hasOwn(catalog, lower) ? lower : Object.hasOwn(BUILTINS, lower) ? lower : null;
        const all = [...new Set([...risks(known, entry.perms), ...(known && catalog[lower] && analyses.get(lower)?.target?.perms ? comparePerms(entry.perms, analyses.get(lower).target.perms) : [])])];
        if (all.length) { issues.push(`项目权限差异：${scope}/${name} ${all.join(',')}`); lines.push(`    ${scope}/${name}：${all.join(',')}`); }
        else lines.push(`    ${scope}/${name}：未超出清单上限（职责仍需核对）`);
      }
    }
    if (!any) lines.push('    未发现项目角色');
  }
  lines.push('技能来源：'); let skillRows = 0;
  for (const role of Object.keys(catalog)) {
    const p = analyses.get(role)?.target?.perms; if (!p) continue;
    if (p.skillsAll || (p.loadSkills && !p.skillsList?.length)) { issues.push(`技能来源：${role} 未限定技能名单`); lines.push(`  ${role}：未限定或为空（风险）`); continue; }
    for (const skill of p.skillsList || []) {
      skillRows++; const sources = safe(skill) ? skillSources(ctx, skill) : [{ name: '<redacted>', state: 'invalid' }], present = sources.filter(x => x.state === 'present'), bad = sources.filter(x => x.state !== 'present');
      if (!present.length) issues.push(`技能缺失：${role}/${label(skill)}`);
      if (bad.length) issues.push(`技能来源异常：${role}/${label(skill)} ${bad.map(x => x.name + ':' + x.state).join(',')}`);
      const project = present.filter(x => x.name.startsWith('workspace')); if (project.length) issues.push(`技能项目覆盖：${role}/${label(skill)} (${project.map(x => x.name).join(',')})`);
      lines.push(`  ${role}/${label(skill)}：${[...present, ...bad].map(x => x.name + (x.state === 'present' ? '' : ':' + x.state)).join(',') || 'missing'}`);
    }
  }
  if (!skillRows) lines.push('  无显式角色技能（load_skills 关闭）');
  lines.push('路由键：');
  for (const role of Object.keys(catalog)) { const status = routing(ctx, role, analyses.get(role)); lines.push(`  ${role} · ${catalog[role].routing} → ${status}`); if (status === 'router-invalid' || status === 'unconfigured') issues.push(`路由键未就绪：${role} (${status})`); }
  const unique = [...new Set(issues)];
  lines.push(`结论：${unique.length ? `发现 ${unique.length} 项问题（只读，未写入）` : '未发现冲突（只读，未写入）'}`);
  if (unique.length) lines.push('问题：' + unique.join('；'));
  return { text: lines.join('\n'), level: unique.length ? 'warning' : 'info' };
}

function diff(ctx, sync) {
  const lines = [sync ? 'pi-agent-router 同步预览 · sync 只读，不在会话内写入' : 'pi-agent-router 角色 Diff · 只读（期望 vs 上次同步 vs 磁盘 vs 当前生效）', ctx.desired.status === 'present' ? '期望：可生成（不输出版本正文或摘要）' : `期望：无法生成（${ctx.desired.field === 'templates' ? 'profiles/*.md' : ctx.desired.field}）`, `受管清单：${ctx.state.status === 'missing' ? '缺失' : ctx.state.status === 'invalid' ? `异常 (${ctx.state.reason})` : `已记录 ${Object.keys(ctx.state.value.profiles).length} 个角色`}`, '仅输出角色标识、状态与布尔差异；不输出角色正文、项目内容或本机路径'];
  let changed = 0;
  for (const role of Object.keys(catalog)) {
    const a = analyze(ctx, role), disk = a.globalFile, dp = disk.status === 'present' || disk.status === 'unparsed';
    const targetSha = a.target?.sha256 || null, templateSha = a.templateSha || null, entry = a.stateEntry;
    const tc = entry && templateSha ? entry.templateSha256 !== templateSha : null, cc = entry && targetSha ? (entry.sha256 !== targetSha && !tc) : null;
    const local = entry ? (dp ? disk.sha256 !== entry.sha256 : false) : dp && targetSha ? (disk.sha256 === targetSha || (templateSha && disk.sha256 === templateSha) ? false : null) : false;
    const states = []; if (ctx.desired.status !== 'present') states.push('target-invalid');
    if (disk.status === 'missing') states.push('missing'); else if (!dp) states.push('source-anomaly:' + disk.status);
    else if (targetSha && disk.sha256 === targetSha) states.push('match'); else if (templateSha && disk.sha256 === templateSha) states.push('matches-template'); else states.push('different');
    if (tc) states.push('template-change'); if (cc) states.push('config-change'); if (local === true) states.push('local-modification');
    if (ctx.state.status === 'invalid') states.push('state-invalid'); if (ctx.state.status === 'missing' && !entry) states.push('baseline-missing');
    if (ctx.state.status === 'present' && !entry) states.push('unlisted'); if (a.overridden) states.push('override:' + a.reasons.join(','));
    const dl = dp ? (targetSha && disk.sha256 === targetSha ? 'match-desired' : templateSha && disk.sha256 === templateSha ? 'match-template' : disk.status === 'unparsed' ? 'unparsed-different' : 'different') : disk.status;
    const sl = entry ? 'recorded' : ctx.state.status === 'present' ? 'unlisted' : ctx.state.status === 'invalid' ? 'invalid' : 'missing';
    lines.push(`  ${role} · 期望 ${a.target ? (a.target.enabled ? '启用' : '停用') : '无效'} · 状态 ${[...new Set(states)].join(',')} · 上次同步 ${sl} · 磁盘 ${dl} · 本地修改 ${local === null ? 'unknown' : local ? 'yes' : 'no'} · 配置变化 ${cc === null ? 'unknown' : cc ? 'yes' : 'no'} · 模板变化 ${tc === null ? 'unknown' : tc ? 'yes' : 'no'} · 当前生效 ${a.source}${a.overridden ? '(skip:' + a.reasons.join(',') + ')' : ''}`);
    if (states.some(t => ['missing', 'different', 'matches-template', 'config-change', 'local-modification', 'state-invalid', 'template-change', 'target-invalid', 'unlisted'].includes(t) || t.startsWith('source-anomaly') || t.startsWith('override:'))) changed++;
  }
  if (!ctx.trusted) lines.push('项目/工作区：未信任，未读取');
  else {
    const overrides = [];
    for (const [scope, layer] of [['workspace', ctx.workspace], ['project', ctx.project]]) { if (!layer) continue; if (layer.status === 'anomaly') overrides.push(`${scope}:anomaly`); for (const { name, lower } of layerRows(layer).rows) if (Object.hasOwn(catalog, lower) || Object.hasOwn(BUILTINS, lower)) overrides.push(`${scope}/${name}`); }
    lines.push(overrides.length ? `同名覆盖：${overrides.join(',')}` : '同名覆盖：未发现');
  }
  if (sync) {
    lines.push(`预览结果：${changed ? changed + ' 个角色需要维护端核对/同步' : '无待同步差异'}`);
    if (ctx.desired.status !== 'present') lines.push('阻断：配置或模板无效，不能同步；请先修正配置。');
    if (ctx.state.status === 'invalid') lines.push('阻断：受管清单异常，需维护端先核对并保留现场。');
    if (!ctx.trusted) lines.push('提示：当前工作区未信任，未检查项目覆盖；同步前由维护端重新核验。');
    lines.push('请通过受管更新器从 npm 同步已发布的插件和角色模板，先验证权限和会话空闲状态。', '这次预览不写入任何文件或清单。');
  } else lines.push(`差异汇总：${changed ? changed + ' 个角色与期望/同步基线不同' : '全部角色一致'}`, '本命令只读，不写入文件或清单。');
  return { text: lines.join('\n'), level: ctx.desired.status !== 'present' || ctx.state.status === 'invalid' ? 'warning' : 'info' };
}
// Call immediately before every discussion dispatch and resume. Pi Web resumes
// its original resources, so the caller must also bind the child to a previously
// authorized dispatch. A role name alone cannot attest an old session snapshot.
export function discussionRoleAllowed(agentDir, ctx, name) {
  try {
    if (!['plan', 'investigate', 'review', 'research'].includes(name) || !isAbsolute(agentDir)) return false;
    // Pi Web re-evaluates trust at spawn. Never inspect an untrusted project or
    // assume a missing/stale trust decision excludes its profiles at dispatch.
    const trusted = ctx?.isProjectTrusted?.();
    if (trusted instanceof Promise) void trusted.catch(() => {});
    if (trusted !== true) return false;
    const cwd = ctx.cwd;
    if (!isAbsolute(cwd)) return false;
    const settings = loadSettings(agentDir, true);
    if (!settings.enabled || (name === 'plan' && !builtinOn(settings, name))) return false;

    const current = build(agentDir, cwd, true, { discussion: true });
    const role = analyze(current, name);
    if (role.overridden || (!current.configMissing && parseToolkit(current.config.value).agentsStatus !== 'ready')) return false;
    // Pi Web builtin plan uses PRESET_READ_ONLY, with no inherited
    // context, skills, extensions, MCP, Codemode or profile model.
    if (name === 'plan') return role.source === 'builtin';
    if (role.source !== 'global' || !role.target?.enabled || role.globalFile.sha256 !== role.target.sha256) return false;
    const entry = current.globalLayer.entries.find(e => e.name === `${name}.md`);
    if (entry?.declared !== name || entry.sha256 !== role.target.sha256) return false;
    // Before the first sync the compiler is the baseline. Once a manifest
    // exists, analyze also checks both hashes. `owned` governs overwrite rights.
    if (current.state.status === 'present' && (!role.stateEntry || role.stateEntry.retired)) return false;
    const p = role.perms;
    return p.enabled && p.tools.length > 0 && p.tools.every(tool => RO.includes(tool)) &&
      !p.defaultTools && !p.wildcard && !p.inherit && !p.loadSkills && !p.skillsAll && !p.skillsList &&
      !p.loadExtensions && !p.ext && p.mcp === 'off' && p.codemode === 'off' && !p.modelSet;
  } catch { return false; }
}
export function roleOverridden(agentDir, cwd, trusted, name) {
  try { if (typeof agentDir !== 'string' || !agentDir || typeof name !== 'string' || !NAME_RE.test(name)) return true; return analyze(build(agentDir, cwd, trusted === true), name).overridden; } catch { return true; }
}
export function registerAgents(pi, agentDir) {
  const run = (rawArgs, ctx) => {
    try {
      let args = typeof rawArgs === 'string' ? rawArgs.trim() : Array.isArray(rawArgs) ? rawArgs.join(' ').trim() : '';
      if (args.startsWith('/')) args = args.slice(1).trim();
      const parts = args ? args.split(/\s+/) : [], mode = parts.length ? parts[0].toLowerCase() : 'status';
      if (!['status', 'doctor', 'diff', 'sync'].includes(mode) || parts.length > 1) { ctx?.ui?.notify?.('用法：/toolkit-agents [doctor|diff|sync]（仅只读诊断；sync 只预览，不写入）', 'warning'); return; }
      if (typeof agentDir !== 'string' || !agentDir) { ctx?.ui?.notify?.('角色诊断暂时不可用（agentDir 无效，只读，未写入）', 'warning'); return; }
      let trusted = false; try { trusted = ctx?.isProjectTrusted?.() === true; } catch { trusted = false; }
      const context = build(agentDir, ctx?.cwd, trusted, { fresh: true }); context.settings = loadSettings(agentDir); context.router = loadRouter(agentDir);
      const report = mode === 'doctor' ? doctor(context, pi) : mode === 'diff' ? diff(context, false) : mode === 'sync' ? diff(context, true) : overview(context, pi);
      ctx?.ui?.notify?.(report.text, report.level);
    } catch { try { ctx?.ui?.notify?.('角色诊断暂时不可用（只读检查失败，未写入）；请检查 agentDir 或稍后重试。', 'warning'); } catch { /* closed UI */ } }
  };
  pi.registerCommand('toolkit-agents', { description: '只读查看角色、来源、权限差异与同步预览（不写入）', handler: async (args, ctx) => run(args, ctx) });
}
