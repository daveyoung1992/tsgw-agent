import test from 'node:test';
import assert from 'node:assert/strict';
import { inventory, measure, registerContext } from '../src/core/context.js';

const tools = ['direct','deferred','codemode','hidden','unknown'].map((exposure,i) => ({
  name: (i%2 ? 'mcp__' : '') + 'fixture_' + i, exposure,
}));

test('exposure inventory is separate from model declarations, even for promoted tools', () => {
  assert.deepEqual(inventory(tools),{direct:1,deferred:1,codemode:1,hidden:1,other:1,mcp:2});
  const sections = {project_context:'aaaa',codemode:'b',skills:'ccc',mcp_servers:'d',agent_router:'ef',toolkit_orchestration:'gh'};
  const system = {sections, toolsAdded:tools.slice(0,2)};
  const m = measure(system, s => Object.values(s.sections).join(''));
  assert.deepEqual(m,{prompt:13, declarations:JSON.stringify(system.toolsAdded).length,declared:2,mcpDeclared:1,
    skills:3,project:4,codemode:1,servers:1,toolkit:4});
  assert.ok(Object.values(m).every(Number.isInteger));
});

test('only numeric summaries persist until shutdown, malformed projections cannot interrupt the host', async () => {
  const hooks={}, messages=Object.freeze([Object.freeze({role:'system',content:'private-text',toolsAdded:tools})]);
  const pi={on:(k,v)=>{hooks[k]=v;},getAllTools:()=>tools,getActiveTools:()=>['codemode'],
    getSettings:()=>({codemode:{mode:'on',inlineBudget:3000}}),registerCommand:(k,v)=>{hooks[k]=v.handler;}};
  registerContext(pi,{ getCurrentSystemMessage: ms=>ms[0],getSystemMessageText:m=>m.content });
  let output;
  const report=async()=>{await hooks['toolkit-context']('',{ui:{notify:s=>{output=s;}}});return output;};
  assert.match(await report(),/没有可用/);
  assert.equal(hooks.context_with_system({messages}),undefined);
  assert.match(await report(),/inlineBudget 3000/);
  assert.match(output,/工具声明 5 项/);
  assert.doesNotMatch(output,/private-text|fixture_/);
  hooks.session_shutdown();
  assert.match(await report(),/没有可用/);
  assert.equal(hooks.context_with_system({messages:null}),undefined);
  assert.match(await report(),/没有可用/);
});
