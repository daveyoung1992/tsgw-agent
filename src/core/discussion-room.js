import { randomUUID } from 'node:crypto';
import { Issues, markCommand } from './discussion-issues.js';
import { firstPrompt, secondPrompt, sharedMaterial, parseReport, contribution } from './discussion-exchange.js';

const roles = [
  ['plan', '提出最简单的可行办法和一个备选方向'],
  ['investigate', '从另一条实现路径出发，找出尚未成立的假设'],
  ['review', '构造会改变决定的反例和最小验证'],
  ['research', '寻找可组合的已有机制，评估证据与代价'],
];
const ongoing = new Set(['queued', 'starting', 'running']);
const terminal = new Set(['completed', 'failed', 'interrupted', 'aborted']);
const ended = new Set(['complete', 'summary', 'stopped', 'paused']);
const body = (s, max) => {
  if (!s || s.length > max || /[\u0000-\u001f]/.test(s)) throw Error(`请输入 1 至 ${max} 个字符的单行文本`);
  return s;
};

// Only interpret a direct request at the start of user input, before skill expansion.
// The subject is data. Never interpret switches embedded in it as meeting options.
const polite = /^(?:请你|请|麻烦你|麻烦|帮我)\s*(?:帮我)?\s*/;
const convene = /^(?:组织|召集|发起|启动|安排|召开|开|让|邀请|使用|用)(?:一场|一次|一个|个)?\s*/;
const group = /^(多(?:个|位|名)?|几[个位名]|[二两三四234][个位名]?)\s*(不同的?\s*)?(?:agents?|智能体|模型|子代理)\s*/i;
const counts = { 二:2, 两:2, 三:3, 四:4 };
const action = /^(?:来|一起|分别|独立|进行|展开|开展|参与)?\s*(?:交叉评审|交叉讨论|讨论|开会|会议)(?:一下)?\s*/;
const skill = /^(?:(?:使用|调用|用|通过|启用)\s*`?multi-agent-deliberation`?|\/skill:multi-agent-deliberation)(?=\s|[：:，,对来讨评]|$)\s*/i;
const about = /^对(.+?)(?:展开|进行|开展)(?:多\s*Agent\s*)?(?:讨论|交叉评审)[。！!]?$/i;
const optOut = /(?:不要|不用|禁止|(?<![特分区])别|先不|暂不|无需|不允许|取消)\s*(?:真的?|实际|自动|直接|再|立即|马上)?\s*(?:启动|发起|组织|开|委派|调用|派发|讨论|使用|多|agent)/i;
const meta = /[吗呢][?？。!！]?$|这句话|这条命令|这个命令|是什么意思|怎么用|如何使用|是否会触发|能否触发|只是示例|仅作示例/;
// A conjunction or possessive directly after the verb usually means the
// meeting itself is being discussed. An explicit topic separator disambiguates.
const incomplete = /^(?:的|和|与|跟|vs\b(?!\s+code\b)|并发表|并(?!发|行)|然后|再|接着|之后|之前|的话|[会组][。！!？?]?$)/i;
const sequence = /^(?:后(?!端|台|续|备|果|期|缀)|时(?:[，,]|会|有|能|要|如何|怎么|是否|为什么))/;
const aboutMeeting = /^(?:大概|通常|一般|预计)?(?:会不会|会有|会用|会选|有什么|能不能|需要|要多久|要多少|在哪里|怎么|如何(?:开始|启动|发起|调用|配置|登记)|失败了|没有响应|没反应)/;

export function meetingInput(event) {
  if (!['interactive','rpc'].includes(event.source) || event.streamingBehavior || event.images?.length ||
      typeof event.text !== 'string') return;
  const line = event.text.trim();
  if (/[\r\n\u2028\u2029]/.test(line) || optOut.test(line) || meta.test(line)) return;
  const request = line.replace(polite, '');
  let topic;
  let flags = '';
  if (skill.test(request)) {
    topic = request.replace(skill, '').replace(/^(?:来|进行)?\s*(?:讨论|评审)(?:一下)?\s*/, '');
  } else {
    const rest = request.replace(convene, '');
    const match = group.exec(rest);
    if (!match) return;
    const tail = rest.slice(match[0].length);
    // Bare descriptions such as “多 Agent 讨论失败了” are ordinary conversation.
    if (rest === line && !/^(?:会议|讨论)[：:]/.test(tail)) return;
    if (about.test(tail)) topic = tail;
    else if (action.test(tail)) topic = tail.replace(action, '').replace(/^[，,：:]?\s*(?:来|一起)?讨论(?:一下)?\s*/, '');
    else return;
    const n = counts[match[1][0]] ?? Number(match[1][0]);
    if (n) flags += ` --members ${n}`;
    if (match[2]) flags += ' --distinct';
  }
  if (incomplete.test(topic) || sequence.test(topic) || aboutMeeting.test(topic)) return;
  topic = topic.replace(/^[，,：:]\s*/, '').replace(about, '$1').trim();
  if (!topic || /^[。！!？?]+$/.test(topic) || topic.startsWith('--')) throw Error('请提供明确议题，例如 /discuss start 评审升级方案');
  return `start${flags} ${topic}`;
}

export function command(line) {
  const [op = '', ...args] = line.trim().split(/\s+/);
  if (['help', 'status', 'issues', 'contributions', 'continue', 'summary', 'stop', 'dismiss'].includes(op) && !args.length) return { op };
  if (op === 'mark') return markCommand(args);
  if (op === 'view' && args.length === 1 && /^[A-D]$/.test(args[0])) return { op, seat: args[0] };
  if (op === 'ask' || op === 'note') {
    const ids = (args.shift() ?? '').split(',');
    if ((op === 'ask' && ids.length !== 1) || ids.some(id => !/^[A-D]$/.test(id)) || new Set(ids).size !== ids.length) {
      throw Error('请用成员编号指定目标，例如 B 或 A,C');
    }
    return { op, ids, text: body(args.join(' '), 400) };
  }
  if (op !== 'start') throw Error('请使用 /discuss help 查看用法');
  let count = 3, mode = 'brainstorm', distinct = false, rounds = 2;
  const seen = new Set();
  while (args[0]?.startsWith('--')) {
    const flag = args.shift();
    if (seen.has(flag)) throw Error('不能重复设置参数');
    seen.add(flag);
    if (flag === '--members' && /^[234]$/.test(args[0])) count = Number(args.shift());
    else if (flag === '--mode' && ['brainstorm', 'challenge'].includes(args[0])) mode = args.shift();
    else if (flag === '--distinct') distinct = true;
    else if (flag === '--rounds' && /^[12]$/.test(args[0])) rounds = Number(args.shift());
    else throw Error('讨论参数无效');
  }
  const topic = body(args.join(' '), 800);
  const seats = roles.slice(0, count).map(([role, focus], i) => {
    const seat = { id: 'ABCD'[i], role, focus };
    return { ...seat, description: `独立发言 ${seat.id}`, prompt: firstPrompt(topic, seat) };
  });
  return { op, mode, topic, seats, distinct, rounds };
}

// Ignore the host's status prefix and only accept structured member statements. A steer can
// produce several replies in one run. All must parse before any are used for sharing.
function statements(text, child) {
  const prefix = `Subagent ${child} completed.\n\n`;
  const start = text.indexOf(prefix);
  if (start < 0) throw Error('无可核对的成员正文');
  const chunks = text.slice(start + prefix.length).trim().split(/\n\n+/);
  if (chunks.length > 12) throw Error('本轮发言过多');
  return chunks.map(parseReport);
}

export class Room {
  constructor(spec, plan) {
    this.id = randomUUID();
    this.mode = spec.mode;
    this.rounds = spec.rounds ?? 2;
    this.issues = new Issues();
    this.topic = spec.topic;
    this.phase = 'first';
    this.round = 1;
    this.plan = plan;
    this.members = spec.seats.map((seat, i) => ({ ...seat, ...plan.assignments[i], status: 'ready', reports: [] }));
    this.contributions = [];
    this.notes = [];
    this.seen = new Set();
  }

  get done() { return ended.has(this.phase); }
  get busy() { return this.members.some(m => ongoing.has(m.status) || m.status === 'dispatching'); }
  get unresolved() { return !this.dismissed && this.members.some(m => m.status === 'unknown'); }
  member(id) {
    const seat = this.members.find(m => m.id === id);
    if (!seat) throw Error('当前讨论没有该成员');
    return seat;
  }

  intervene(cmd) {
    if (cmd.op === 'stop' || cmd.op === 'summary') {
      if (this.phase === 'stopping' || this.phase === 'stopped') return;
      this.phase = cmd.op === 'stop' ? 'stopping' : 'summary';
      // Only an explicit user stop can ask again for a previously unconfirmed stop.
      if (cmd.op === 'stop') for (const m of this.members) {
        if (m.stopPending) {
          m.stopRequested = m.stopPending = false;
          m.status = 'running';
        }
      }
      for (const q of this.notes) {
        if (q.state === 'pending') q.state = 'withdrawn';
        if (q.state === 'queued' || q.state === 'sending') q.state = 'unresolved';
      }
      for (const m of this.members) if (m.status === 'ready') m.status = 'skipped';
      return;
    }
    if (this.done || this.phase === 'stopping') throw Error('讨论已结束或暂停，不能追加任务');
    if (cmd.op === 'continue') return;
    if (!['ask', 'note'].includes(cmd.op) || this.notes.length + cmd.ids.length > 12) throw Error('无效请求或已达补充上限');
    const seats = cmd.ids.map(id => this.member(id));
    if (seats.some(m => !['running', 'queued', 'starting', 'completed'].includes(m.status))) throw Error('成员还不能接收插话');
    if (seats.some(m => this.notes.some(q => q.id === m.id && (q.state === 'unresolved' ||
        (q.text === cmd.text && ['pending', 'sending', 'queued'].includes(q.state)))))) {
      throw Error('该成员已有同一条待办或未确认的插话，请先核对');
    }
    for (const m of seats) {
      const key = `Q${this.notes.length + 1}`;
      this.notes.push({ key, id: m.id, text: cmd.text, state: 'pending' });
      this.issues.add(key, cmd.text);
    }
  }

  // Produce a proposal for the chair. Only accept() may bind a session to the seat.
  next() {
    if (this.done) return [];
    if (this.phase === 'stopping') {
      const active = this.members.filter(m => ongoing.has(m.status) && m.child && !m.stopRequested);
      const queued = active.filter(m => m.status === 'queued');
      if (!active.length && !this.busy) {
        if (this.members.some(m => m.status === 'unknown')) this.pause('部分成员终态未知');
        else { this.phase = 'stopped'; this.reason = undefined; }
      }
      return (queued.length ? queued : active).map(m => ({ id: m.id, name: 'stop_subagent', args: { agent_id: m.child } }));
    }
    const followUps = [];
    for (const m of this.members) {
      const q = this.notes.find(n => n.id === m.id && n.state === 'pending');
      if (!q || m.status === 'dispatching') continue;
      if (this.notes.some(n => n.id === m.id && n.state === 'unresolved')) {
        for (const n of this.notes) if (n.id === m.id && n.state === 'pending') n.state = 'unresolved';
        continue;
      }
      if (['queued', 'starting'].includes(m.status)) continue;
      if (m.status !== 'running' && m.status !== 'completed') { q.state = 'unresolved'; continue; }
      const message = `用户补充 ${q.key}。请在 idea 中用【${q.key}】标出补答。沿用原发言格式和只读范围。\n${q.text}`;
      followUps.push(m.status === 'running'
        ? { id: m.id, key: q.key, name: 'steer_subagent', args: { agent_id: m.child, message } }
        : { id: m.id, key: q.key, name: 'Agent', args: { resume: m.child, description: `补答 ${q.key}`, prompt: message, run_in_background: true } });
    }
    if (followUps.length) return followUps;
    const initial = this.members.filter(m => m.status === 'ready');
    if (initial.length) return initial.map(m => ({ id: m.id, name: 'Agent', args: {
      subagent_type: m.role, description: m.description, prompt: m.prompt, run_in_background: true,
    } }));
    if (this.busy) return [];
    if (this.round === 1 && this.rounds === 2) {
      // An unconfirmed steer can still be queued on older hosts. Never resume that session.
      const sources = this.members.filter(m => m.status === 'completed' && m.reports[0]?.shareable &&
        !this.notes.some(q => q.id === m.id && q.state !== 'linked'));
      const reports = sources.map(m => ({ id: m.id, report: m.reports[0].report }));
      const exchange = [];
      for (const m of sources) {
        const prompt = secondPrompt(this.mode, m, reports);
        if (!prompt) continue;
        m.sources = [m.id, ...sharedMaterial(this.mode, m, reports).map(s => s.id)];
        exchange.push({ id: m.id, name: 'Agent', args: {
          resume: m.child, description: `交叉讨论 ${m.id}`, prompt, run_in_background: true,
        } });
      }
      if (exchange.length) {
        this.round = 2;
        this.phase = 'exchange';
        return exchange;
      }
    }
    this.phase = 'complete';
    return [];
  }

  sent(action, call) {
    const m = this.member(action.id);
    if (action.key) this.notes.find(q => q.key === action.key).state = 'sending';
    if (action.name === 'stop_subagent') m.stopRequested = true;
    if (action.name === 'Agent') {
      m.status = 'dispatching';
      if (!action.args.resume) m.initialCall = call;
      m.descriptionSent = action.args.description;
      m.call = call;
      m.round = this.round;
    }
  }

  missing(action) {
    if (action.key) this.notes.find(q => q.key === action.key).state = 'unresolved';
    if (action.name !== 'steer_subagent') this.member(action.id).status = 'unknown';
    this.pause('缺少工具终态，请核对原会话。不会自动重试。');
  }

  accept(action, data, text, error = false, verify) {
    const m = this.member(action.id);
    const q = action.key && this.notes.find(n => n.key === action.key);
    if (action.name === 'steer_subagent') {
      q.state = error || this.done || this.phase === 'stopping' ? 'unresolved' : 'queued';
      return;
    }
    if (!data || data.kind !== 'pi-web-subagent' || typeof data.sessionId !== 'string' || !data.sessionId ||
        (data.description && data.description !== m.descriptionSent) || data.profile !== m.role ||
        (m.child && m.child !== data.sessionId) || this.members.some(s => s !== m && s.child === data.sessionId)) {
      if (q) q.state = 'unresolved';
      m.status = 'unknown';
      this.pause('回执与成员不符或运行状态未知');
      return;
    }
    m.child = data.sessionId;
    if (q) q.state = this.done || this.phase === 'stopping' ? 'unresolved' : 'queued';
    if (ongoing.has(data.status)) {
      m.status = data.status;
      if (m.stopRequested) {
        m.status = 'unknown';
        m.stopPending = true;
        this.pause('停止仍未确认，请核对原会话');
      }
      return;
    }
    if (!terminal.has(data.status)) {
      m.status = 'unknown';
      this.pause('未知的运行状态');
      return;
    }
    this.finish(data, text, verify);
  }

  finish(data, text, verify) {
    const m = this.members.find(s => s.child && s.child === data?.sessionId);
    if (!m || data.kind !== 'pi-web-subagent' || data.profile !== m.role || !terminal.has(data.status) ||
        (data.description && data.description !== m.descriptionSent) ||
        (!ongoing.has(m.status) && m.status !== 'dispatching' && !m.stopPending)) return false;
    const key = `${m.child}/${data.completedAt}`;
    if (this.seen.has(key) || (m.completedAt && data.completedAt < m.completedAt)) return false;
    if (!data.completedAt || !Number.isFinite(Date.parse(data.completedAt))) {
      m.status = 'unknown';
      this.pause('不能确定回执属于哪一轮');
      return false;
    }
    this.seen.add(key);
    m.completedAt = data.completedAt;
    m.status = data.status;
    if (m.stopPending) {
      m.stopPending = false;
      if (!this.busy && this.members.every(s => s.status !== 'unknown')) {
        this.phase = 'stopped';
        this.reason = undefined;
      }
      return true;
    }
    if (this.done || this.phase === 'stopping') return true;
    const questions = this.notes.filter(q => q.id === m.id && q.state === 'queued');
    if (data.status === 'completed' && verify && !verify(m, data.completedAt)) {
      m.status = 'invalid';
      this.pause('无法确认成员的模型、推理档位或会话归属，已停止采纳。');
    } else if (data.status === 'completed') {
      try {
        const rows = statements(text, m.child).map(report => {
          const credit = contribution(m.id, m.round, report, m.sources ?? []);
          const abstained = report.kind === 'none' && !report.idea && !report.evidence && !report.refs.length;
          if (!credit && !abstained) throw Error('发言语义或引用来源无效');
          return { report, credit };
        });
        for (const { report, credit } of rows) {
          const ref = `${m.id}.${m.reports.length + 1}`;
          const shareable = m.round === 1 && !m.reports.length && !/【Q\d+】/.test(report.idea) &&
            (!questions.length || rows.length > 1);
          m.reports.push({ round: m.round, ref, report, shareable });
          if (credit) this.contributions.push({ ...credit, ref, model: m.model, revision: null,
            call: m.call, completedAt: m.completedAt, sources: credit.refs.map(id => this.member(id).reports[0].ref) });
          this.issues.add(ref, report.question);
          for (const id of credit?.refs ?? []) this.issues.cite(this.member(id).reports[0].ref, ref);
          for (const q of questions) if (report.idea.includes(`【${q.key}】`)) {
            q.state = 'linked';
            this.issues.cite(q.key, ref);
          }
        }
      } catch { m.status = 'invalid'; }
    }
    for (const q of questions) if (q.state === 'queued') q.state = 'unresolved';
    return true;
  }

  pause(reason) { this.phase = 'paused'; this.reason = reason; }

  // The branch journal contains identifiers, not another copy of prompts and member prose.
  snapshot() {
    return { version: 1, id: this.id, phase: this.phase, mode: this.mode, round: this.round, reason: this.reason,
      summaryState: this.summaryState, dismissed: this.dismissed,
      baselineFamilies: this.plan.baselineFamilies, families: this.plan.families,
      members: this.members.map(({ id, role, model, family, price, child, round, call, descriptionSent, completedAt, status }) =>
        ({ id, role, model, family, price, child, round, call, descriptionSent, completedAt, status })),
      notes: this.notes.map(({ key, id, state }) => ({ key, id, state })),
      issues: this.issues.snapshot(), contributions: structuredClone(this.contributions) };
  }
}
