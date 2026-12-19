const workflows = [
  ['coordination', ['toolkit-orchestration']],
  ['investigation', ['toolkit-investigation']],
  ['discussion before planning', ['discuss-first']],
  ['plan review', ['plan-review-loop']],
  ['implementation', ['implement-plan-loop', 'toolkit-implementation']],
  ['review', ['toolkit-review']],
  ['deliberation', ['multi-agent-deliberation', 'toolkit-deliberation']],
];

// The caller controls host compatibility, injection, and the effective skill list.
export function orchestrationGuide(availableSkills, discussion = false) {
  const enabled = new Set(availableSkills);
  const references = workflows.flatMap(([phase, candidates]) => {
    if (discussion && phase === 'deliberation') return [];
    const skill = candidates.find(name => enabled.has(name));
    return skill ? [`${skill} for ${phase}`] : [];
  });

  const instructions = [
    'Proactively delegate independent investigations or disjoint edits in complex requests when useful and permitted. Handle simple or tightly coupled work directly and honor opt-outs.',
    'Use available host tools. Give each delegate a focused natural-language brief with context, scope, writable files, constraints, and acceptance evidence. Keep dependent work ordered, preserve explicit model choices and resumed sessions, and leave routing to the host or configured selector.',
    'Use fresh read-only reviewers for consequential changes when available. Without delegation tools, work locally and disclose limits on independence. Verify diffs and evidence yourself. If a Goal is active, collect child results before marking it complete. Report blocked when required independent verification is unavailable. Never replay failed writes automatically. Check task state and side effects before retrying. Keep delegation coordinated by the parent.',
  ];
  if (discussion) {
    instructions.push(
      'Use the built-in /discuss controller exclusively for multi-agent meetings and cross-model deliberation. Keep /discuss start and the direct single-line fast path for clear, self-contained topics. Once registered, follow only the current chair instructions: reproduce the complete tool-call manifest in one response with exact order, arguments and short references, without extra calls. Honor its waiting, summary and stop instructions.',
      'If the latest actual user request in ordinary chat explicitly asks to convene a meeting or conduct cross-model deliberation and no meeting is registered for that request, the main model must call start_discussion({topic, members?, distinct?, mode?, rounds?}) alone in its response, with no other tool calls. Do this on the first response, before any tools. If the topic cannot be inferred, ask only for the missing information. Resolve references such as "this plan" from the conversation. Provide a concrete proposal or plan reference, necessary background and constraints in topic, using 1 to 800 characters on one line. Summarize multiline requests as needed and exclude private or sensitive material, secrets and unnecessary context. Set optional parameters according to the user request and omit unspecified options to use controller defaults.',
      'Do not start a meeting for negated or deferred requests, quoted or historical requests, usage questions, ordinary discussion, or ordinary delegation such as parallel investigation, implementation or independent review. Ordinary delegation remains available. If start_discussion or the controller is unavailable or registration fails, explain the blocker and suggest /toolkit-doctor. Do not require the user to manually send /discuss start. Never call start_discussion again for an already registered request or simulate a meeting with individual Agent calls or a separate skill.',
    );
  }
  if (references.length) {
    instructions.push(`When applicable, follow ${references.join(', ')}. Preserve existing workflow gates and stop conditions.`);
  }
  return instructions.join(' ');
}
