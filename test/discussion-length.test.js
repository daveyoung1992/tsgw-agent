import assert from 'node:assert/strict';
import test from 'node:test';
import { contribution, firstPrompt, parseReport, secondPrompt, sharedMaterial } from '../src/core/discussion-exchange.js';

const seat = { id: 'A', role: 'plan', focus: '独立分析' };
const report = { idea: '观点', question: '问题？', evidence: '待核实', kind: 'idea', refs: [] };
const encode = value => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

test('report length guidance is advisory in both rounds and modes', () => {
  const prompts = [firstPrompt('议题', seat), ...['brainstorm', 'challenge'].map(mode =>
    secondPrompt(mode, seat, [{ id: 'B', report }]))];
  for (const prompt of prompts) {
    assert.match(prompt, /idea 和 question 各建议 400 字以内，evidence 建议 600 字以内/);
    assert.match(prompt, /必要时可充分展开/);
    assert.match(prompt, /只输出一行 JSON/);
  }
});

test('long fields, serialized reports and whitespace are accepted without loss', () => {
  const long = {
    idea: '字'.repeat(771) + '末',
    question: '问题'.repeat(12000) + '？',
    evidence: '依据\n\n引用 "idea": \\ \u2028\u2029'.repeat(2000) + '末',
    kind: 'idea', refs: [],
  };
  assert.equal(long.idea.length, 772);
  assert.ok(long.question.length > 24000);
  const text = encode(long);
  assert.ok(text.length > 24000);
  const parsed = parseReport(text);
  assert.deepEqual(parsed, long);
  assert.deepEqual(parseReport(' '.repeat(10001) + text + '\t'), long);
  assert.deepEqual(contribution('B', 1, parsed, []), {
    id: 'B', round: 1, kind: 'idea', refs: [], status: 'pending',
  });
  const reports = [{ id: 'B', report: parsed }];
  assert.deepEqual(sharedMaterial('brainstorm', seat, reports), [{ id: 'B', idea: long.idea, question: long.question }]);
  assert.deepEqual(sharedMaterial('challenge', seat, reports), [{ id: 'B', question: long.question }]);
});

test('long reports still require a single valid JSON object with exact fields, types, kind and refs', () => {
  const long = { ...report, idea: '字'.repeat(25000) };
  const text = encode(long);
  const { evidence, ...missing } = long;
  for (const value of [missing, { ...long, extra: true }, { ...long, idea: 42 },
    { ...long, question: null }, { ...long, evidence: [] }, { ...long, kind: 'verified' },
    { ...long, kind: ['idea'] }, { ...long, refs: 'A' }, { ...long, refs: ['A', 'A'] },
    { ...long, refs: ['AA'] }, { ...long, refs: [1] }, { ...long, refs: Array(27).fill('A') }]) {
    assert.throws(() => parseReport(encode(value)));
  }
  for (const invalid of [null, long, text.slice(0, -1), `说明 ${text}`, `${text}${text}`, `${text}\n${text}`,
    `\`\`\`json\n${text}\n\`\`\``, JSON.stringify(long, null, 2), `${text}\r`, `${text}\n`,
    text.replace('问题？', '\u2028'), text.replace('问题？', '\u2029')]) {
    assert.throws(() => parseReport(invalid));
  }
  for (const key of ['idea', '\\u0069dea']) {
    assert.throws(() => parseReport(`{"${key}":"重复",${text.slice(1)}`), /重复字段/);
  }
  assert.equal(contribution('A', 1, { ...long, refs: ['B'] }, []), null);
  assert.equal(contribution('A', 2, { ...long, kind: 'combination', refs: ['B'] }, ['A', 'B']), null);
});
