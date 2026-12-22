import assert from 'node:assert/strict';
import test from 'node:test';
import { orchestrationGuide } from '../src/core/orchestration.js';

const toolkitSkills = [
  'toolkit-orchestration',
  'toolkit-investigation',
  'toolkit-implementation',
  'toolkit-review',
  'toolkit-deliberation',
];

const existingSkills = [
  'discuss-first',
  'implement-plan-loop',
  'plan-review-loop',
  'multi-agent-deliberation',
];

test('the enabled controller supersedes independent deliberation skills and preserves registered chair rules', () => {
  const guide = orchestrationGuide([...toolkitSkills, ...existingSkills], true);
  assert.match(guide, /\/discuss start/);
  assert.match(guide, /single-line fast path for clear, self-contained topics/);
  assert.match(guide, /Once registered, follow only the current chair instructions/);
  assert.match(guide, /complete tool-call manifest in one response with exact order, arguments and short references, without extra calls/);
  assert.match(guide, /waiting, summary and stop instructions/);
  assert.doesNotMatch(guide, /multi-agent-deliberation|toolkit-deliberation/);
  assert.match(guide, /discuss-first/);
  assert.match(guide, /toolkit-investigation/);
});

test('ordinary chat meeting requests instruct the main model to register once with a standalone tool call', () => {
  const guide = orchestrationGuide([], true);
  for (const requirement of [
    /latest actual user request in ordinary chat explicitly asks to convene a meeting or conduct cross-model deliberation and no meeting is registered for that request/,
    /main model must call start_discussion\(\{topic, members\?, distinct\?, mode\?, rounds\?\}\) alone in its response, with no other tool calls/,
    /Resolve references such as "this plan" from the conversation/,
    /concrete proposal or plan reference, necessary background and constraints in topic/,
    /1 to 800 characters on one line/,
    /Summarize multiline requests as needed/,
    /exclude private or sensitive material, secrets and unnecessary context/,
    /optional parameters according to the user request and omit unspecified options/,
    /unavailable or registration fails, explain the blocker and suggest \/toolkit-doctor/,
    /Do not require the user to manually send \/discuss start/,
    /Never call start_discussion again for an already registered request or simulate a meeting with individual Agent calls or a separate skill/,
  ]) {
    assert.match(guide, requirement);
  }
  assert.doesNotMatch(guide, /suggest \/discuss start/);
});

test('meeting guidance excludes non-meeting requests and preserves ordinary delegation', () => {
  const guide = orchestrationGuide([], true);
  assert.match(guide, /Do not start a meeting for negated or deferred requests, quoted or historical requests, usage questions, ordinary discussion, or ordinary delegation/);
  assert.match(guide, /parallel investigation, implementation or independent review/);
  assert.match(guide, /Ordinary delegation remains available/);
  assert.match(guide, /Proactively delegate independent investigations or disjoint edits/);
});

test('disabled discussion retains standalone deliberation workflows without mentioning the start tool', () => {
  for (const skill of ['multi-agent-deliberation', 'toolkit-deliberation']) {
    const guide = orchestrationGuide([skill], false);
    assert.ok(mentions(guide, skill));
    assert.doesNotMatch(guide, /start_discussion|\/discuss start/);
  }
});

function mentions(guide, name) {
  return guide.split(/[ ,]+/).includes(name);
}

test('keeps core guidance available without any skills', () => {
  const guide = orchestrationGuide([]);
  for (const requirement of [
    /^Proactively delegate/,
    /independent investigations or disjoint edits/,
    /simple or tightly coupled work directly and honor opt-outs/,
    /natural-language brief/,
    /preserve explicit model choices and resumed sessions/,
    /leave routing to the host or configured selector/,
    /fresh read-only reviewers/,
    /Without delegation tools, work locally/,
    /Verify diffs and evidence/,
    /Never replay failed writes automatically/,
    /Check task state and side effects before retrying/,
  ]) {
    assert.match(guide, requirement);
  }
  for (const name of [...toolkitSkills, ...existingSkills]) {
    assert.equal(mentions(guide, name), false, name);
  }
});

test('references enabled toolkit skills without copying arbitrary names into the prompt', () => {
  const enabled = Object.freeze(['toolkit-review', 'toolkit-review', 'unrelated-skill', 'toolkit-investigation']);
  const guide = orchestrationGuide(enabled);
  assert.equal(guide, orchestrationGuide(['toolkit-investigation', 'toolkit-review']));
  assert.equal(guide.match(/toolkit-review/g)?.length, 1);
  for (const name of toolkitSkills) {
    assert.equal(mentions(guide, name), enabled.includes(name), name);
    assert.equal(mentions(orchestrationGuide(toolkitSkills), name), true, name);
  }
});

test('prefers existing workflows for matching phases and preserves their gates', () => {
  const guide = orchestrationGuide([...toolkitSkills, ...existingSkills]);
  for (const name of existingSkills) {
    assert.equal(mentions(guide, name), true, name);
  }
  for (const name of ['toolkit-implementation', 'toolkit-deliberation']) {
    assert.equal(mentions(guide, name), false, name);
  }
  for (const name of ['toolkit-orchestration', 'toolkit-investigation', 'toolkit-review']) {
    assert.equal(mentions(guide, name), true, name);
  }
  assert.match(guide, /Preserve existing workflow gates and stop conditions/);
  assert.match(orchestrationGuide(['plan-review-loop', 'toolkit-implementation']), /toolkit-implementation for implementation/);
});
