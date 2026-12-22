import test from 'node:test';
import assert from 'node:assert/strict';
import { meetingInput } from '../src/core/discussion-input.js';
import { command, startSpec } from '../src/core/discussion-room.js';
import { mountDiscussion } from '../src/core/discussion-controller.js';

const input = (text, extra) => ({ source:'rpc', text, ...extra });

test('direct requests including the legacy skill select the same command and roster', () => {
  for (const text of ['组织多个 Agent 讨论长期整改方案', '开个多agent会议讨论长期整改方案',
    '让多个模型交叉评审长期整改方案', '使用 multi-agent-deliberation 对长期整改方案展开多 Agent 讨论。',
    '请用 `multi-agent-deliberation` 讨论长期整改方案', '请组织多智能体对长期整改方案进行交叉评审',
    '/skill:multi-agent-deliberation 长期整改方案', '让多个模型分别讨论长期整改方案', '多 Agent 讨论：长期整改方案']) {
    assert.deepEqual(command(meetingInput(input(text))),command('start 长期整改方案'),text);
  }
  assert.equal(meetingInput(input('让两个不同模型讨论一下切换方案',{source:'interactive'})), 'start --members 2 --distinct 切换方案');
  assert.equal(meetingInput(input('组织多 Agent 讨论后端改造，特别讨论失败恢复')), 'start 后端改造，特别讨论失败恢复');
  assert.equal(meetingInput(input('组织多个 Agent 讨论：怎么开始')), 'start 怎么开始');
  assert.equal(meetingInput(input('组织多个 Agent 讨论 VS Code 插件方案')), 'start VS Code 插件方案');
  assert.equal(meetingInput(input('让几个不同模型讨论一下切换方案')), 'start --distinct 切换方案');
  assert.throws(()=>meetingInput(input('组织多个 Agent 讨论 --members 4 方案')),/明确议题/);
});

test('ordinary delegation, quotes, historical references and indirect inputs do not open a room', () => {
  for (const text of ['讨论一下这个方案','对长期整改方案展开讨论','多 Agent 讨论失败了','组织多个 Agent 讨论这句话是什么意思',
    '组织多个 Agent 讨论和单个 Agent 讨论有什么区别','组织多个 Agent 讨论的代码在哪里',
    '让多个模型讨论 vs 单模型的优缺点','让多个 Agent 讨论并给出建议','让多个 Agent 讨论并发表意见','组织多个 Agent 讨论方案，不要开太多轮',
    '让多个 Agent 讨论后实现方案','组织多个 Agent 讨论后给出建议','让多个 Agent 讨论后再决定',
    '组织多个 Agent 讨论怎么开始','组织多个 Agent 讨论需要准备什么','组织多个 Agent 讨论大概要多久',
    '使用 multi-agent-deliberation 需要什么前提','开个多模型讨论会','开多个 Agent 讨论组',
    '组织多 Agent 讨论需要多少费用？','组织多 Agent 讨论后有什么效果？','组织多 Agent 讨论方案，先别真的开会',
    '使用 multi-agent-deliberation 会有什么问题？','让多个 Agent 并行调查后实现方案','不要组织多个 Agent 讨论方案','让两个模型讨论方案，先不要开会',
    '使用 multi-agent-deliberation 讨论方案可以吗？','> 组织多 Agent 讨论方案','“组织多 Agent 讨论方案”',
    '请解释如何使用 multi-agent-deliberation','举例\n组织多 Agent 讨论方案','组织多 Agent 讨论方案\n只是示例']) {
    assert.equal(meetingInput(input(text)),undefined,text);
  }
  for (const extra of [{source:'extension'},{source:undefined},{streamingBehavior:'steer'},{images:[{}]}]) {
    assert.equal(meetingInput(input('组织多 Agent 讨论方案',extra)),undefined);
  }
});

test('context-dependent and multi-line prompts reach the model; structured topics never become switches', () => {
  for (const text of ['请几个agent一起讨论一下你这个方案','你和其他几个 AI 商量一下。',
    '你们先讨论讨论，再给我一个最终结论。','针对刚才的方案开个多模型会议。\n请只讨论一轮。',
    '组织多个 Agent 讨论'+'题'.repeat(801)]) assert.equal(meetingInput(input(text)),undefined,text);
  const spec = startSpec({topic:'--members 4\n分批更新', members:2, mode:'challenge', rounds:1, distinct:true});
  assert.equal(spec.topic,'--members 4 分批更新');
  assert.equal(spec.seats.length,2);
  assert.ok(spec.distinct);
  assert.equal(spec.rounds,1);
  assert.equal(spec.mode,'challenge');
  for (const opts of [{members:5},{mode:'other'},{rounds:0},{distinct:'false'},{topic:'  '}]) {
    assert.throws(()=>startSpec({topic:'评审',...opts}));
  }
});

test('a model cannot reuse a prior user turn or start from indirect messages, children or nested tools', async () => {
  const events = {}, entries = [];
  let def, assistant;
  const ctx = { isIdle:()=>true, signal:new AbortController().signal,
    sessionManager:{getEntries:()=>entries,getBranch:()=>[{message:assistant}]} };
  mountDiscussion({on(name,fn){events[name]=fn;}, registerCommand(){}, registerTool(d){def=d;}}, {journal:'test'});
  assert.equal(def.exposure,'model-only');
  const prompt = '请和其他几位同事商量一下上面的方案';
  const args = {topic:'升级方案'};
  const call = {toolName:def.name,toolCallId:'id',input:args};
  const emit = () => {
    assistant={role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',name:def.name,id:'id',arguments:args}]};
    events.message_end({message:assistant},ctx);
  };
  for (const event of [input('不要开会'),input('“请开会”'),input(prompt,{source:'extension'}),input(prompt,{streamingBehavior:'steer'}),input(prompt,{images:[{}]})]) {
    await events.input(event,ctx);
    events.before_agent_start({messageType:'user',prompt:event.text},ctx);
    emit();
    assert.ok((await events.tool_call(call,ctx)).block);
  }
  for (const kind of ['child','custom','changed','late','nested','settled','tree']) {
    if (kind==='child') entries.push({type:'custom',customType:'pi-web:subagent'});
    await events.input(input(prompt),ctx);
    events.before_agent_start({messageType:kind==='custom'?'custom':'user',prompt:kind==='changed'?'different':prompt},ctx);
    if (kind==='late') events.message_end({message:{role:'assistant',content:[]}},ctx);
    emit();
    if (kind==='settled') events.agent_settled({},ctx);
    if (kind==='tree') events.session_tree();
    assert.ok((await events.tool_call({...call,parentToolCallId:kind==='nested'?'nested':undefined},ctx)).block,kind);
    await assert.rejects(()=>def.execute('id',args,ctx.signal,null,ctx),/没有有效/);
    entries.length=0;
  }
});

test('failed starts do not fall back to ordinary Agent calls or bypass compatibility and busy checks', async () => {
  let hook, enabled = false;
  const notices = [];
  mountDiscussion({on(name,fn){ if (name==='input') hook=fn; }, registerCommand(){}},
    {journal:'test',compatible:()=>enabled,onNotice:msg=>notices.push(msg)});
  const entries = [{type:'custom', customType:'pi-web:subagent'}];
  const ctx = {isIdle:()=>false,sessionManager:{getEntries:()=>entries}};
  const request = input('组织多 Agent 讨论方案');
  assert.equal(await hook(request,ctx),undefined);
  entries.pop();
  assert.equal(await hook(input('讨论一下方案'),ctx),undefined);
  assert.deepEqual(await hook(request,ctx),{action:'handled'});
  enabled = true;
  assert.deepEqual(await hook(request,ctx),{action:'handled'});
  assert.equal(await hook(input('组织多 Agent 讨论'),ctx),undefined);
  assert.deepEqual(await hook(input('组织多 Agent 讨论 --members 4'),ctx),{action:'handled'});
  assert.equal(await hook(input('组织多 Agent 讨论'+'题'.repeat(801)),ctx),undefined);
  assert.throws(()=>startSpec({topic:'题'.repeat(801)}),/800/);
  assert.match(notices[0],/v2/);
  assert.match(notices[1],/尚未结束/);
  assert.match(notices[2],/明确议题/);
});
