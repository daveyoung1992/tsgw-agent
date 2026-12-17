// Questions remain visible independently of the chair's prose. A citation is not proof
// of resolution. Only an explicit command from the user changes the review state.
const states = {
  pending: '待核对', answered: '已回应', verified: '已核实', refuted: '已证伪',
  disputed: '仍有分歧', deferred: '待调查', outside: '超出范围',
};
const ref = /^[A-D]\.\d{1,3}$/;
const questionId = /^(?:[A-D]\.\d{1,3}|Q\d{1,2})$/;
export const oneLine = text => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();

export function markCommand(args) {
  const [id, state, sources] = args;
  const refs = sources?.split(',') ?? [];
  if (args.length < 2 || args.length > 3 || !questionId.test(id) || !Object.hasOwn(states, state) ||
      refs.length > 12 || refs.some(r => !ref.test(r)) || new Set(refs).size !== refs.length) {
    throw Error('/discuss mark 议题编号 pending|answered|verified|refuted|disputed|deferred|outside [发言编号,…]');
  }
  return { op: 'mark', id, state, refs };
}

export class Issues {
  items = new Map();
  add(id, text) {
    const question = oneLine(text);
    if (!question || this.items.has(id)) return;
    this.items.set(id, { id, question, state: 'pending', citedBy: [], links: [], covered: false });
  }
  cite(source, reply) {
    const item = this.items.get(source);
    if (item && !item.citedBy.includes(reply)) item.citedBy.push(reply);
  }
  mark({ id, state, refs }, members) {
    const item = this.items.get(id);
    if (!item || !Object.hasOwn(states, state)) throw Error('没有该议题或状态无效');
    const known = new Set(members.flatMap(m => m.reports.map(r => r.ref)));
    if (refs.some(r => !known.has(r))) throw Error('请使用本场已经收到的发言编号');
    item.state = state;
    item.links = refs;
  }
  // Only a dedicated disposition line counts as coverage. A general bibliography
  // such as "sources: [A.1, B.1]" must never hide an open question.
  review(text) {
    for (const line of text.split(/\r?\n/)) {
      const part = /^\s*【([A-D]\.\d{1,3}|Q\d{1,2})】\s*(回应|未决|分歧|超出范围)\s+(.+)$/u.exec(line);
      const item = part && this.items.get(part[1]);
      if (item && oneLine(part[3])) item.covered = true;
    }
    return this.uncovered();
  }
  uncovered() { return [...this.items.values()].filter(q => !q.covered && q.state === 'pending'); }
  snapshot() { return [...this.items.values()].map(({ question, ...rest }) => structuredClone(rest)); }
  list() { return [...this.items.values()].map(({ id, question, state }) => ({ id, question, state: states[state] })); }
}

export function showIssues(items, live) {
  if (!items?.length) return '还没有记录到议题。';
  return items.map(q => {
    const line = [`【${q.id}】${states[q.state] ?? '待核对'}`, q.covered ? '总结已列出' : '总结未列出',
      q.citedBy.length && `相关发言 ${q.citedBy.join('、')}`, q.links.length && `用户关联 ${q.links.join('、')}`];
    const text = live?.items.get(q.id)?.question;
    return line.filter(Boolean).join(' · ') + (text ? `\n${text}` : '');
  }).join('\n');
}
