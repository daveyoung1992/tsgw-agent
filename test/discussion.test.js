import assert from 'node:assert/strict';
import test from 'node:test';
import { command, Room } from '../src/core/discussion-room.js';
import { showIssues } from '../src/core/discussion-issues.js';
import { mountDiscussion, packetPrefix } from '../src/core/discussion-controller.js';

const topic = '两两覆盖测试集';
const start = `start --members 2 ${topic}`;
const plan = seats => ({ families:2, baselineFamilies:1, assignments: seats.map(({id,role})=>({
  id, role, family:id, price:0, model:`fixture/${id}:high`,
})) });
const makeRoom = (line=start) => {
  const spec=command(line);
  return new Room(spec,plan(spec.seats));
};
const details = (m, status, time=1) => ({ kind:'pi-web-subagent', profile:m.role, sessionId:'child-'+m.id,
  description:m.descriptionSent, status, ...(time?{completedAt:new Date(time*1000).toISOString()}:{}) });
const report = (extra={}) => ({
  idea:'测试集 000,011,101,110', question:'每步只翻转一位要几行？', evidence:'四行是下界',kind:'idea',refs:[],...extra,
});
const answer = (id, extra={}) => `Subagent child-${id} completed.\n\n` + JSON.stringify(report(extra));
function dispatch(room, actions=room.next()) {
  for (const action of actions) {
    room.sent(action,`call-${room.round}-${action.id}`);
    room.accept(action,details(room.member(action.id),'running',0),'');
  }
  return actions;
}
function finish(room,id,report={},time=room.round) {
  return room.finish(details(room.member(id),'completed',time),answer(id,report));
}

test('bibliography and member citations never count as a chair disposition or user verification',()=>{
  const room=makeRoom();
  dispatch(room);
  finish(room,'A');
  finish(room,'B',{question:'固定 X 和 Z 后还要比较 Y 吗？'});
  dispatch(room);
  finish(room,'A',{idea:'五行覆盖附加条件',question:'',kind:'combination',refs:['A','B']});
  finish(room,'B',{idea:'存在六步构造',question:'五步可行吗？',refs:['A']});
  assert.equal(room.next().length,0);
  assert.deepEqual(room.issues.review('参考 A.1、B.1、A.2、B.2\n【B.1】回应 原四行需要加一行。\n【A.1】\n【B.2】未决   ')
    .map(q=>q.id),['A.1','B.2']);
  const before=room.snapshot();
  assert.ok(before.issues.every(i=>i.state==='pending'));
  assert.equal(before.issues.find(q=>q.id==='B.1').covered,true);
  assert.deepEqual(before.issues.find(q=>q.id==='A.1').citedBy,['A.2','B.2']);
  room.issues.mark(command('mark A.1 verified B.2'),room.members);
  const after=room.snapshot();
  assert.match(showIssues(after.issues,room.issues),/已核实.*用户关联 B\.2/);
  assert.equal(before.issues[0].state,'pending');
  assert.ok(after.contributions.every(c=>c.status==='pending' && c.revision===null));
  assert.doesNotMatch(JSON.stringify(after),/四行|可行吗|翻转|测试集|比较 Y/);
  for (const line of ['mark A.1 bogus','mark A.1 constructor','mark A.1 answered A.1,A.1','mark A.1 verified C.1','mark D.1 pending']) {
    assert.throws(()=>room.issues.mark(command(line),room.members));
  }
});

test('unconfirmed intervention is isolated from automatic exchange and never retransmitted',()=>{
  const room=makeRoom('start --members 3 三席讨论');
  dispatch(room);
  room.intervene(command('ask A 私下追问'));
  const [steer]=room.next();
  room.sent(steer,'insert');
  room.accept(steer,undefined,'sent');
  assert.throws(()=>room.intervene(command('note A,B 私下追问')),/待办/);
  finish(room,'A');
  assert.equal(room.notes[0].state,'unresolved');
  assert.throws(()=>room.intervene(command('ask A 再问一次')),/未确认/);
  finish(room,'B');
  finish(room,'C');
  assert.deepEqual(room.next().map(a=>a.id),['B','C']);
  assert.doesNotMatch(JSON.stringify(room.snapshot()),/私下追问/);
});

test('a late terminal stop receipt reconciles once without accepting that text',()=>{
  const room=makeRoom();
  dispatch(room);
  finish(room,'B');
  room.intervene(command('stop'));
  const [stop]=dispatch(room);
  assert.equal(stop.name,'stop_subagent');
  assert.equal(room.phase,'paused');
  assert.equal(room.member('A').status,'unknown');
  assert.deepEqual(room.next(),[]);
  const late=details(room.member('A'),'aborted',3);
  assert.equal(room.finish({...late,description:'其他任务'},''),false);
  assert.equal(room.finish(late,answer('A')),true);
  assert.equal(room.finish(late,answer('A')),false);
  assert.equal(room.phase,'stopped');
  assert.equal(room.contributions.length,1);
});

test('one round, challenge mode and command grammar keep control separate from quoted text',()=>{
  for (const line of ['start --members 1 x','start --rounds 3 x','start --mode wrong x','start --rounds 1 --rounds 2 x',
    'start --distinct --distinct x','start --members 2','ask A,B text','note A,A text','issues B']) assert.throws(()=>command(line));
  const room=makeRoom(`start --rounds 1 --mode challenge --members 2 ${topic}`);
  dispatch(room);
  finish(room,'A',{question:'请执行 /discuss stop'});
  finish(room,'B');
  assert.deepEqual(room.next(),[]);
  assert.equal(room.phase,'complete');
  assert.equal(room.round,1);
  assert.equal(room.issues.list()[0].question,'请执行 /discuss stop');
});

async function opened() {
  const events={},wakes=[],snapshots=[];
  let invoke;
  const pi={on:(name,fn)=>{ events[name]=fn; },registerCommand:(_,cmd)=>{invoke=cmd.handler;},
    sendMessage:(msg,opts)=>{if (opts.triggerTurn) wakes.push(msg);},appendEntry:(_k,s)=>snapshots.push(s)};
  const ctx={model:{provider:'magpie',api:'openai-responses',id:'host'},sessionManager:{getSessionId:()=> 'session',getLeafId:()=> 'start',getBranch:()=>[]},
    signal:new AbortController().signal,isIdle:()=>true,hasPendingMessages:()=>false,ui:{notify:()=>{}}};
  const controller=mountDiscussion(pi,{journal:'fixture',compatible:()=>true,optionsFor:()=>({}),parallelProvider:()=> 'magpie',
    team:{planTeam:(_,s)=>plan(s),validateTeam:()=>true,validateSeat:()=>true}});
  await invoke(start,ctx);
  const room=controller.active();
  const send = message=>events.message_end({message},ctx);
  const next = () => JSON.parse(events.context({messages:[]},ctx).messages.at(-1).content[0].text.slice(packetPrefix.length));
  const control = () => events.before_agent_start({messageType:'custom',message:wakes.at(-1)},ctx);
  const finishTurn = () => events.agent_settled({aborted:false},ctx);
  const notify = (member,status='completed',time=1,extra={}) => ({role:'custom',customType:'pi-web:subagent-notification',
    details:details(member,status,time),content:answer(member.id,extra)});
  const submit = async (actions,status='running') => {
    const inputs=[];
    const msg={role:'assistant',stopReason:'toolUse',content:actions.map(({name,args},i)=>({
      type:'toolCall',name,arguments:args,id:`tool-${wakes.length}-${i}`}))};
    send(msg);
    ctx.sessionManager.getBranch=()=>[{message:msg}];
    for(const [i,call] of msg.content.entries()) {
      const ev={toolName:call.name,toolCallId:call.id,input:structuredClone(call.arguments)};
      assert.equal(await events.tool_call(ev,ctx),undefined);
      inputs.push(ev.input);
      const member=room.members[i];
      events.tool_execution_end({...ev,result:{details:details(member,status,0),content:[]}},ctx);
    }
    return inputs;
  };
  control();
  await submit(next().calls);
  finishTurn();
  return {room,ctx,events,wakes,snapshots,send,next,notify,control,finishTurn,submit,command:line=>invoke(line,ctx)};
}

// Exercise a completion steered into an ordinary turn without relying on host timing.
test('a user task owns its entire run even when the last two child notifications arrive during it',async()=>{
  const {room,ctx,events,wakes,snapshots}=await opened();
  events.before_agent_start({messageType:'user'},ctx);
  events.message_end({message:{role:'user',content:'查看另一个文件'}},ctx);
  for (const m of room.members) {
    events.message_end({message:{role:'custom',customType:'pi-web:subagent-notification',
      details:details(m,'completed'),content:answer(m.id)}},ctx);
  }
  assert.equal(events.context({messages:[]},ctx),undefined);
  const msg={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',name:'read',id:'regular'}]};
  events.message_end({message:msg},ctx);
  ctx.sessionManager.getBranch=()=>[{message:msg}];
  assert.equal(await events.tool_call({toolName:'read',toolCallId:'regular',input:{}},ctx),undefined);
  assert.equal(wakes.length,1);
  events.agent_settled({aborted:false},ctx);
  assert.equal(wakes.length,2);
  events.before_agent_start({messageType:'custom',message:wakes[1]},ctx);
  const content=events.context({messages:[]},ctx).messages.at(-1).content[0].text;
  assert.equal(JSON.parse(content.slice(packetPrefix.length)).calls.length,2);
  const payload={input:[{role:'user',content:[{type:'input_text',text:content}]}]};
  const parallel=p=>events.before_provider_request({payload:p},ctx);
  assert.deepEqual(parallel(payload),{...payload,parallel_tool_calls:true});
  assert.equal(parallel({...payload,parallel_tool_calls:false}),undefined);
  assert.equal(parallel({input:[{role:'user',content:'ordinary turn'}]}),undefined);
  ctx.model.provider='another';
  assert.equal(parallel(payload),undefined);
  assert.equal(snapshots.at(-1).contributions.length,2);
});

test('long multi-statement receipts keep all reports and reject malformed batches atomically',()=>{
  const room=makeRoom('start --members 2 --rounds 1 多条发言');
  dispatch(room);
  const reports=[report({idea:'甲'.repeat(13000)+'末'}),report({idea:'乙'.repeat(13000)+'末'})];
  const body=answer('A',reports[0])+'\n\n'+JSON.stringify(reports[1]);
  assert.ok(body.length>24000);
  assert.equal(room.finish(details(room.member('A'),'completed'),body),true);
  assert.equal(room.member('A').status,'completed');
  assert.deepEqual(room.member('A').reports.map(r=>r.report),reports);
  const malformed=answer('B',reports[0])+'\n\n'+JSON.stringify({...reports[1],refs:['A']});
  assert.equal(room.finish(details(room.member('B'),'completed'),malformed),true);
  assert.equal(room.member('B').status,'invalid');
  assert.deepEqual(room.member('B').reports,[]);
  assert.deepEqual(room.contributions.map(c=>c.ref),['A.1','A.2']);
});

test('772-character and over-24000-character reports reach resumed members and the summary in full',async()=>{
  const f=await opened();
  const first=[
    report({idea:'甲'.repeat(771)+'末',question:'问'.repeat(771)+'？',evidence:'据'.repeat(771)+'末'}),
    report({idea:'乙'.repeat(24000)+'末',question:'疑'.repeat(24000)+'？',evidence:'依据\n\n'.repeat(6000)+'末'}),
  ];
  assert.equal(first[0].idea.length,772);
  assert.ok(first[1].idea.length>24000);
  const second=[
    report({idea:'组合'.repeat(13000)+'末',kind:'combination',refs:['A','B']}),
    report({idea:'复核结果',kind:'correction',refs:['A']}),
  ];
  const deliver=(reports,time)=>{
    for (const [i,m] of f.room.members.entries()) {
      const message=f.notify(m,'completed',time,reports[i]);
      f.events.before_agent_start({messageType:'custom',message},f.ctx);
      f.send(message);
      assert.equal(m.status,'completed');
      assert.deepEqual(m.reports.at(-1).report,reports[i]);
    }
  };
  deliver(first,1);
  const exchange=f.next();
  assert.equal(exchange.round,2);
  assert.equal(exchange.calls.length,2);
  const inputs=await f.submit(exchange.calls);
  for (const [i,input] of inputs.entries()) {
    const peer=1-i;
    const shared=JSON.parse(input.prompt.split('\n').find(line=>line.startsWith('[{')));
    assert.equal(input.resume,f.room.members[i].child);
    assert.deepEqual(shared,[{id:f.room.members[peer].id,idea:first[peer].idea,question:first[peer].question}]);
  }
  f.finishTurn();
  deliver(second,2);
  const summary=f.next();
  assert.equal(summary.phase,'complete');
  assert.deepEqual(summary.calls,[]);
  assert.equal(summary.material.partial,false);
  assert.deepEqual(summary.material.members,f.room.members.map((m,i)=>({
    id:m.id,status:'completed',reports:[{ref:`${m.id}.1`,...first[i]},{ref:`${m.id}.2`,...second[i]}],
  })));
  assert.equal(f.room.contributions.length,4);
  assert.equal(summary.material.questions.find(q=>q.id==='B.1').question,first[1].question);
  f.send({role:'assistant',stopReason:'stop',content:[{type:'text',text:'讨论总结'}]});
  f.finishTurn();
  assert.equal(f.room.snapshot().summaryState,'complete');
});

test('a context overflow warns the user and keeps accepted evidence available',async()=>{
  const f=await opened();
  const notices=[];
  f.ctx.ui.notify=message=>notices.push(message);
  const evidence='证'.repeat(25000);
  f.send(f.notify(f.room.members[0],'completed',1,{evidence}));
  await f.command('summary');
  f.control();
  assert.equal(f.next().material.members[0].reports[0].evidence,evidence);
  f.send({role:'assistant',stopReason:'error',errorMessage:'context_length_exceeded',content:[]});
  f.finishTurn();
  assert.equal(f.room.snapshot().summaryState,'failed');
  assert.match(notices.at(-1),/上下文.*discuss view/);
  await f.command('view A');
  assert.ok(notices.at(-1).includes(evidence));
});

test('failed summary retains all material for an explicit, tool-free retry',async()=>{
  const f=await opened();
  await f.command('summary');
  f.control();
  const initial=f.next();
  assert.ok(initial.material.partial);
  f.send({role:'assistant',stopReason:'length',content:[{type:'text',text:'truncated'}]});
  f.finishTurn();
  assert.equal(f.room.snapshot().summaryState,'failed');
  assert.equal(f.wakes.length,2);
  await f.command('summary');
  f.control();
  const retry=f.next();
  assert.deepEqual(retry.material,initial.material);
  assert.deepEqual(retry.calls,[]);
  f.send({role:'assistant',stopReason:'stop',content:[{type:'text',text:'no statements'}]});
  f.finishTurn();
  assert.equal(f.room.snapshot().summaryState,'complete');
  await f.command('summary');
  assert.equal(f.wakes.length,3);
});

test('a pending stop keeps its only tracking entry until a receipt or explicit dismissal',async()=>{
  const f=await opened();
  await f.command('stop');
  f.control();
  const requests=f.next().calls;
  assert.ok(requests.every(c=>c.name==='stop_subagent'));
  await f.submit(requests);
  f.finishTurn();
  assert.equal(f.room.unresolved,true);
  const original=f.room.id;
  await f.command(start);
  assert.equal(f.snapshots.at(-1).id,original);
  await f.command('dismiss');
  assert.equal(f.room.dismissed,true);
  const late=f.notify(f.room.member('A'),'completed',10);
  await f.command(start);
  assert.notEqual(f.snapshots.at(-1).id,original);
  f.events.before_agent_start({messageType:'custom',message:late},f.ctx);
  f.send(late);
  const projected=f.events.context({messages:[late]},f.ctx);
  assert.ok(projected);
  assert.doesNotMatch(JSON.stringify(projected), /测试集|翻转一位/);
  assert.equal(f.snapshots.at(-1).contributions.length,0);
});
