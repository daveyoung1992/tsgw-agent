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
export function orchestrationGuide(availableSkills) {
  const enabled = new Set(availableSkills);
  const references = workflows.flatMap(([phase, candidates]) => {
    const skill = candidates.find(name => enabled.has(name));
    return skill ? [`${skill} for ${phase}`] : [];
  });

  const instructions = [
    'Proactively delegate independent investigations or disjoint edits in complex requests when useful and permitted. Handle simple or tightly coupled work directly and honor opt-outs.',
    'Use available host tools. Give each delegate a focused natural-language brief with context, scope, writable files, constraints, and acceptance evidence. Keep dependent work ordered, preserve explicit model choices and resumed sessions, and leave routing to the host or configured selector.',
    'Use fresh read-only reviewers for consequential changes when available. Without delegation tools, work locally and disclose limits on independence. Verify diffs and evidence yourself. If a Goal is active, collect child results before marking it complete. Report blocked when required independent verification is unavailable. Never replay failed writes automatically. Check task state and side effects before retrying. Keep delegation coordinated by the parent.',
  ];
  if (references.length) {
    instructions.push(`When applicable, follow ${references.join(', ')}. Preserve existing workflow gates and stop conditions.`);
  }
  return instructions.join(' ');
}
