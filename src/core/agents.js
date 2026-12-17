// Pure profile compiler shared by runtime diagnostics and the release planner.
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = ['read','grep','find','ls'];
const edit = [...read,'edit','write'];
const execute = [...edit,'bash'];
const roles = {debug:execute,docs:edit,investigate:read,research:read,review:read,test:execute,visual:read};
export const catalog = Object.freeze(Object.fromEntries(Object.entries(roles).map(([name,tools]) => [name,
  Object.freeze({version:1, routing:name, tools:Object.freeze(tools),
    skills:Object.freeze(name==='review'?['toolkit-review']:[])})])));

const names = Object.keys(catalog);
const record = value => value !== null && typeof value==='object' && !Array.isArray(value);
function check(ok, field, why='invalid') {
  if (!ok) throw Error(field+' · '+why);
}
function fields(object, allowed, field) {
  check(record(object) && Object.keys(object).every(k=>allowed.includes(k)),field,'unexpected key or type');
}
function subset(value, allowed, field) {
  check(Array.isArray(value) && value.every(k=>allowed.includes(k)),field,'not allowed');
  return allowed.filter(k=>value.includes(k));
}

export function readTemplates() {
  return Object.fromEntries(names.map(name=>{
    const file = new URL('../../profiles/'+name+'.md', import.meta.url);
    const meta = lstatSync(file);
    check(meta.isFile() && meta.nlink===1 && meta.size<=65536,'profiles/'+name);
    return [name,readFileSync(file,'utf8')];
  }));
}

export function validateAgents(config) {
  check(record(config),'config');
  if (!Object.hasOwn(config,'agents')) return {};
  check(config.schemaVersion===1,'schemaVersion');
  fields(config.agents,['profiles'],'agents');
  const {profiles={}} = config.agents;
  fields(profiles,names,'agents.profiles');
  const result = {};
  for (const [name, entry] of Object.entries(profiles)) {
    const path = 'agents.profiles.'+name;
    fields(entry,['enabled','skills','tools'],path);
    const {enabled=true,skills=[],tools=catalog[name].tools} = entry;
    check(typeof enabled==='boolean',path+'.enabled');
    const selected = subset(tools,catalog[name].tools,path+'.tools');
    check(selected.length>0,path+'.tools','empty lists can restore host defaults');
    const requested = subset(skills,catalog[name].skills,path+'.skills');
    // No installed host has yet proven source isolation for dynamically discovered skills.
    check(!requested.length,path+'.skills','skill isolation unverified');
    result[name] = {enabled,tools:selected,skills:requested};
  }
  return result;
}

export function renderProfiles(config,templates=readTemplates()) {
  const overrides = validateAgents(config);
  const profiles = {}, enabled = {};
  fields(templates,names,'templates');
  for (const name of names) {
    const original=templates[name], base=catalog[name];
    const prefix='---\nname: '+name+'\n';
    check(typeof original==='string' && original.startsWith(prefix),'template.'+name);
    const [,header,body] = original.split('---\n');
    check(body && original=== '---\n'+header+'---\n'+body,'template.'+name);
    const rows=header.trimEnd().split('\n');
    const keys=rows.map(line=>line.split(':')[0]);
    const expected=['name','display_name','description','tools','load_skills','load_extensions','codemode','mcp','inherit_context','prompt_mode'];
    check(keys.length===expected.length && expected.every(k=>keys.includes(k)) &&
      ['tools: '+base.tools.join(', '),'load_skills: false','load_extensions: false','mcp: off','codemode: off',
       'inherit_context: false','prompt_mode: append'].every(line=>rows.includes(line)),'template.'+name,'unexpected defaults');
    const option=overrides[name];
    enabled[name] = option?.enabled ?? true;
    profiles[name] = original.replace(prefix, enabled[name]?prefix:prefix+'enabled: false\n')
      .replace('tools: '+base.tools.join(', ')+'\n','tools: '+(option?.tools??base.tools).join(', ')+'\n');
  }
  return {profiles,enabled};
}

if (process.argv[2]==='--render' && process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const {config,templates} = JSON.parse(readFileSync(0,'utf8'));
    process.stdout.write(JSON.stringify(renderProfiles(config,templates)));
  } catch (error) {
    console.error(error.message.includes(' · ')?error.message:'Invalid profile input');
    process.exitCode=1;
  }
}
