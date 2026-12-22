import test from 'node:test';
import assert from 'node:assert/strict';
import { registerGoal } from '../src/core/goal.js';
import { ENTRY, account, create, current, exhausted, parseCommand, report, revise, settle } from '../src/core/goal-state.js';

function fixture() {
  const tools = {}, hooks = {}, logs = [], notices = [], calls = [];
  const ctx = {ui:{notify:msg=>notices.push(msg)}, isIdle:()=>true, hasPendingMessages:()=>false,
    abort:()=>{ ctx.aborted=true; }, sessionManager:{getBranch:()=>logs,getEntries:()=>logs}};
  const pi = {getCommands:()=>[], getActiveTools:()=>['codemode'], getAllTools:()=>Object.values(tools),
    on:(k,h)=>{hooks[k]=h;}, registerCommand:(k,c)=>{hooks[k]=c.handler;},registerTool:t=>{tools[t.name]=t;},
    appendEntry:(customType,data)=>logs.push({type:'custom',customType,data}),
    sendMessage:(message,opts)=>{calls.push({message,opts});}};
  registerGoal(pi);
  const emit = (name, data={})=>hooks[name](data,ctx);
  emit('session_start');
  const tool = (name,params={})=>tools[name].execute('id',params,new AbortController().signal,null,ctx);
  const cmd = text=>emit('goal',text);
  function boundary(name,event) {
    const result = emit(name,{entries:[],outcome:'completed',context:{pendingMessages:[]},...event});
    if (result?.entries) logs.push(...result.entries);
    return result;
  }
  function turn(text='Working',usage={totalTokens:100},toolResults=[]) {
    return boundary('turn_end',{message:{role:'assistant',content:[{type:'text',text}],stopReason:'stop',usage},toolResults});
  }
  return {pi,ctx,logs,notices,calls,cmd,tool,emit,turn,read:()=>current(logs),settle:e=>boundary('agent_before_settle',e)};
}

test('goal options validate ranges and separate verb-like objectives',()=>{
  assert.deepEqual(parseCommand('start --budget 900 --turns=7 --rounds 2 status'),{action:'start',objective:'status',options:{budget:900,turns:7,rounds:2}});
  for (const spec of ['--budget 0 x','--rounds 101 x','--budget 4 --budget 6 x','resume --turns nope','update','pause x','--unknown 1 x']) assert.throws(()=>parseCommand(spec));
  assert.throws(()=>create('  '));
  assert.throws(()=>create('a'.repeat(4001)));
  assert.throws(()=>current([{type:'custom',customType:ENTRY,data:{status:'active'}}]));
});

test('status and history are local, incomplete goals cannot be replaced or silently resumed',async()=>{
  const f=fixture(); await f.cmd('implement docs'); await f.cmd('status');await f.cmd('history');await f.cmd('other task');
  assert.equal(f.calls.length,1); assert.equal(f.read().objective,'implement docs');
  await f.cmd('update updated objective');assert.equal(f.read().status,'paused');
  await f.cmd('resume'); assert.equal(f.calls.length,2); assert.equal(f.read().objective,'updated objective');
  await f.cmd('clear'); assert.equal(f.read(),null);assert.equal(f.settle(),undefined);
  await f.cmd('resume');assert.equal(f.calls.length,2);
});

test('a host tool allowlist cannot leave a running goal without update_goal',async()=>{
  const f=fixture(); f.pi.getAllTools=()=>[];
  await f.cmd('work'); assert.equal(f.calls.length,0);assert.equal(f.read(),null);
});

test('usage sums reported total or components only once and never grants a budget reset',()=>{
  let g=create('job',{budget:10});
  g=account(g,{usage:{totalTokens:4,input:4}});assert.equal(g.used,4);
  g=account(g,{});assert.equal(g.unknown,1);
  g=account(g,{usage:{input:1,output:2,cacheRead:2,cacheWrite:1}});
  assert.equal(g.status,'budget_limited');assert.equal(g.used,10);
  assert.throws(()=>revise(g,parseCommand('resume')));
  const next=revise(g,parseCommand('resume --budget 20'));
  assert.equal(next.used,10);assert.equal(next.status,'active');
});

test('stop during before-settle wins even after Pi commits the pending continuation entry',async()=>{
  const f=fixture();await f.cmd('work');f.turn();
  const prior={type:'custom',customType:'prior',data:1};
  const result=f.settle({entries:[prior]});assert.ok(result.continue);assert.equal(result.entries[0],prior);
  assert.equal(result.entries.at(-1).type,'custom_message');
  f.emit('agent_settled',{aborted:true});assert.equal(f.read().status,'paused');
  f.emit('session_start');assert.equal(f.settle(),undefined);assert.equal(f.calls.length,1);
});

test('branch switches and reload disarm work and never start another provider request',async()=>{
  const f=fixture();await f.cmd('branch A'); const active=f.logs.at(-1);
  f.logs.length=0;f.emit('session_tree');assert.equal(f.read(),null);
  f.logs.push(active);f.emit('session_start');assert.equal(f.read().status,'paused');
  assert.equal(f.calls.length,1);assert.equal(f.settle(),undefined);
});

test('tool creation requires a matching user request, subagents cannot mutate the goal',async()=>{
  const f=fixture();const run=()=>f.tool('create_goal',{objective:'check tests'});
  await assert.rejects(run());
  f.emit('input',{source:'extension',text:'创建 Goal'});await assert.rejects(run());
  f.emit('input',{source:'rpc',text:'可以创建 Goal 吗？'});await assert.rejects(run());
  for (const text of ['> 创建 Goal','请阅读以下内容\n创建 Goal','不要创建 Goal','审核方案']) {
    f.emit('input',{source:'rpc',text});await assert.rejects(run());
  }
  f.emit('input',{source:'rpc',text:'请创建 Goal 并按方案实施'});await run();
  assert.equal((await f.tool('get_goal')).details.goal.status,'active');await assert.rejects(run());
  f.logs.push({type:'custom',customType:'pi-web:subagent'});f.emit('session_start');
  await assert.rejects(f.tool('update_goal',{status:'complete',evidence:'done'}));
  assert.equal(f.calls.length,0);assert.equal(f.settle(),undefined);
});

test('completion needs evidence and blocked needs a reason; terminal updates cannot be replayed',async()=>{
  for(const [status,field] of [['complete','evidence'],['blocked','reason'],['paused','reason']]){
    const f=fixture();await f.cmd('work');
    await assert.rejects(f.tool('update_goal',{status}));
    await f.tool('update_goal',{status,[field]:'test/check.js passed all cases'});
    await assert.rejects(f.tool('update_goal',{status:'active',progress:'more'}));
    f.turn();assert.equal(f.read().status,status);assert.equal(f.settle(),undefined);
  }
});

test('no progress, exhausted allowance, errors, user decisions and denied operations stop continuation',async()=>{
  const g=create('one');assert.equal(settle(settle(g)).status,'paused');
  const first=settle(report(g,{status:'active',progress:'checked source'}));
  assert.equal(first.stalls,0);assert.equal(settle(first).stalls,1);
  const limited=settle(create('limited',{rounds:1}));assert.ok(exhausted(limited));assert.equal(settle(limited).status,'budget_limited');
  for(const input of ['error','waiting','denied','limit']){
    const f=fixture();await f.cmd(input==='limit'?'--turns 1 work':'work');
    f.turn(input==='waiting'?'请确认下一步？':'work',undefined,input==='denied'?[{isError:true,content:'denied'}]:[]);
    assert.ok(!f.settle({outcome:input==='error'?'error':'completed'})?.continue);
    assert.equal(f.read().status,input==='limit'?'budget_limited':'blocked');
    if(input==='denied')assert.equal(f.ctx.aborted,true);
  }
});

test('other continuations, user queues and explicit pause never enqueue a competing request',async()=>{
  const f=fixture();await f.cmd('work');f.turn();
  assert.equal(f.settle({continue:true}),undefined);
  assert.equal(f.settle({context:{pendingMessages:[{}]}}),undefined);
  f.ctx.hasPendingMessages=()=>true;assert.equal(f.settle(),undefined);
  f.ctx.isIdle=()=>false;await f.cmd('pause');assert.equal(f.read().status,'paused');
  assert.equal(f.calls.length,1);
});
