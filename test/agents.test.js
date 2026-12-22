import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog, readTemplates, renderProfiles } from '../src/core/agents.js';
import { parseToolkit } from '../src/core/config.js';

const options = profiles => ({schemaVersion:1,agents:{profiles}});
const limited = options({visual:{enabled:false},test:{tools:['ls','read','read','find','grep']}});

test('all default profile bytes are stable, tool subsets are canonical and disabled files stay present',()=>{
  const initial=renderProfiles({});
  assert.equal(Object.keys(catalog).length,7);
  assert.deepEqual(initial.profiles,readTemplates());
  assert.ok(Object.values(initial.enabled).every(Boolean));
  const reduced=renderProfiles(limited);
  assert.match(reduced.profiles.test,/^tools: read, grep, find, ls$/m);
  assert.match(reduced.profiles.visual,/^name: visual\nenabled: false$/m);
  assert.equal(reduced.enabled.visual,false);
  assert.equal(reduced.profiles.debug,initial.profiles.debug);
  assert.equal(renderProfiles(options({review:{skills:[]}})).profiles.review,initial.profiles.review);
});

test('invalid agent settings cannot expand capabilities or disable unrelated modules',()=>{
  for(const profiles of [{foo:{}},{review:null},{plan:{}},{debug:{enabled:'yes'}},{docs:{model:'foreign'}},
      ...[[],['*'],['all'],['none'],['write'],['tool_search'],['mcp__*'],['bash'],['read\nmcp: on']].map(tools=>({review:{tools}})),
      {review:{skills:['not-allowed']}},{review:{skills:['toolkit-review']}},{docs:{load_extensions:true}},
      JSON.parse('{"__proto__":{}}')]) {
    const config=options(profiles);
    assert.throws(()=>renderProfiles(config),/agents/);
    const parsed=parseToolkit(config);
    assert.equal(parsed.agentsStatus,'invalid');
    assert.ok(parsed.modules.goal && parsed.modules.router && parsed.modules.mcp);
  }
  const templates=readTemplates();templates.review=templates.review.replace('mcp: off','mcp: on');
  assert.throws(()=>renderProfiles({},templates),/unexpected defaults/);
});
