import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadToolkit, parseToolkit } from '../src/core/config.js';
import { discover, registerToolkit } from '../src/core/toolkit.js';

const core = {name:'toolkit-orchestration',filePath:fileURLToPath(new URL('../skills/toolkit-orchestration/SKILL.md',import.meta.url))};
const base = parseToolkit({schemaVersion:1});
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(),'pi-toolkit-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('only local schema v1 options can override presets, unknown values disable extension modules', t=>{
  const dir = sandbox(t);
  assert.equal(loadToolkit(dir).status,'defaults');
  for (const preset of ['default','personal','work']) {
    assert.equal(parseToolkit({schemaVersion:1,preset}).modules.discussion,false);
    assert.equal(parseToolkit({schemaVersion:1,preset,modules:{discussion:true}}).modules.discussion,true);
  }
  assert.equal(parseToolkit({schemaVersion:1,preset:'personal'}).modules.router,false);
  assert.equal(parseToolkit({schemaVersion:1,preset:'personal',modules:{router:true}}).modules.router,true);
  for (const invalid of [{preset:'constructor'},{schemaVersion:2},{skills:{go:null}},{modules:{router:1}},
    {endpoint:'example.invalid'},{modules:{network:true}},{modules:{discussion:'on'}},{skills:['go']},{skills:{go:true}}]) {
    writeFileSync(join(dir,'pi-toolkit.json'),JSON.stringify({schemaVersion:1,...invalid}));
    const options = loadToolkit(dir);
    assert.equal(options.status,'invalid');
    assert.deepEqual(Object.keys(options.modules).sort(),Object.keys(base.modules).sort());
    assert.ok(Object.values(options.modules).every(value=>value===false));
  }
});

test('explicit opt-out, trust and previous sources take priority over markers', t=>{
  const cwd=sandbox(t);
  writeFileSync(join(cwd,'test'),'');
  symlinkSync('test',join(cwd,'go.mod'));
  assert.equal(discover(base,cwd,true,[core]),'no-go-marker');
  writeFileSync(join(cwd,'go.work'),'');
  assert.equal(discover(base,cwd,true,[core]),'enabled');
  assert.equal(discover({...base,go:'off'},cwd,true,[core]),'disabled');
  assert.equal(discover({...base,go:'on'},cwd,false,[core]),'untrusted');
  assert.equal(discover(base,cwd,true,[core,{name:'toolkit-go-check'}]),'already-present');
  assert.equal(discover(base,cwd,true,[]),'core-filtered-or-shadowed');
});

test('guidance does not require a configured router and skips children and TSGW', t=>{
  const dir=sandbox(t), hooks={}, commands=[], notes=[];
  const pi={on:(name,fn)=>{hooks[name]=fn;},registerCommand:(n,c)=>{hooks[n]=c.handler;},
    getCommands:()=>commands,getActiveTools:()=>['Agent'],getAllTools:()=>[{name:'Agent',parameters:{properties:
      Object.fromEntries(['model','prompt','resume'].map(k=>[k,{type:'string'}]))}}]};
  const ctx={sessionManager:{getEntries:()=>[]},ui:{notify:text=>notes.push(text)}};
  const opts={...base,modules:{...base.modules,router:false}};
  registerToolkit(pi,opts,join(dir,'missing'));
  const turn = () => {
    const event = {systemPromptOptions:{skills:[core],sections:{}}};
    hooks.before_agent_start(event,ctx);
    return event.systemPromptOptions.sections.toolkit_orchestration;
  };
  assert.match(turn(),/Proactively delegate/);
  commands.push({source:'extension',name:'tsgw'});
  assert.equal(turn(),undefined);
  hooks['toolkit-doctor']('',ctx);
  assert.match(notes[0],/TSGW/);
  assert.ok(!notes[0].includes(dir));
  commands.pop();
  ctx.sessionManager.getEntries=()=>[{type:'custom',customType:'pi-web:subagent'}];
  assert.equal(turn(),undefined);
});
