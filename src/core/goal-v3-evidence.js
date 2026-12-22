import { validateItems } from './goal-panel.js';

const MAX_CHECKS = 32;
const MAX_FACTS = 256;
const MAX_REPORTS = 128;
const MAX_ID = 128;
const MAX_EVIDENCE = 1200;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0;
}

function identifier(value) {
  return text(value, MAX_ID) && value === value.trim();
}

function emptyObservations() {
  return { baselined: false, facts: [], pending: false, reports: [], issue: null };
}

/** Return a copy of the host's check definitions. An omitted list means self-check.
 * Each id is unique across both kinds. Invalid definitions throw at configuration time.
 */
export function validateChecks(checks = []) {
  if (!Array.isArray(checks) || checks.length > MAX_CHECKS) {
    throw new TypeError(`验收项必须是至多 ${MAX_CHECKS} 项的数组。`);
  }
  const ids = new Set();
  const validated = [];
  for (const check of checks) {
    if (
      !record(check) ||
      !identifier(check.id) ||
      !['tool', 'manual'].includes(check.kind) ||
      !text(check.label, 240)
    ) {
      throw new TypeError('验收项必须包含有效的 id、kind 和 label。');
    }
    if (ids.has(check.id)) throw new TypeError(`验收项 id 重复（${check.id}）。`);
    ids.add(check.id);
    validated.push({ id: check.id, kind: check.kind, label: check.label.trim() });
  }
  return validated;
}

function factKey({ object, item, milestone }) {
  return JSON.stringify([object, item, milestone]);
}

function checkedFact(fact) {
  if (
    !record(fact) ||
    ![fact.object, fact.item, fact.milestone, fact.version].every(identifier) ||
    (fact.baseline !== undefined && typeof fact.baseline !== 'boolean') ||
    (fact.revoked !== undefined && typeof fact.revoked !== 'boolean')
  ) {
    throw new TypeError('可信观察必须包含有效的 object、item、milestone 和 version。');
  }
  return { object: fact.object, item: fact.item, milestone: fact.milestone, version: fact.version };
}

function blocked(observations, code, reason, fact) {
  const issue = fact ? { code, reason, fact } : { code, reason };
  return { ...observations, pending: false, issue };
}

/** Merge the patch into the goal. Supply current milestones for registered objects
 * and checks, with known pending statuses filtered out by the trusted adapter.
 * The first array (including []) establishes the baseline. Later baseline:true
 * facts are recorded without credit. The adapter emits revoked:true for a
 * confirmed disappearance and handles unknown outcomes at the settlement gate.
 * Versions are opaque. The adapter orders snapshots and detects domain conflicts.
 * Two versions of one fact in the same batch conflict. Across batches the latest
 * version replaces the previous one without adding credit.
 * Revocation, conflict and overflow persist an issue without throwing or applying
 * a partial batch. Malformed inputs throw TypeError. The host must block on an
 * issue or adapter error. A goal content change starts with null again.
 */
export function observe(g, facts) {
  if (!Array.isArray(facts)) throw new TypeError('可信观察必须是数组。');
  const observations = g.observations ?? emptyObservations();
  if (observations.issue) return { observations };
  const capacity = () => ({
    observations: blocked(
      observations,
      'fact-capacity',
      `可信观察达到容量上限（${MAX_FACTS} 项），请核对记录。`,
    ),
  });
  if (facts.length > MAX_FACTS) return capacity();

  const batch = new Map();
  for (const input of facts) {
    const fact = checkedFact(input);
    const key = factKey(fact);
    const previous = batch.get(key);
    if (input.revoked) {
      return { observations: blocked(observations, 'revoked', '可信回执已撤回，请核对相应验收项。', fact) };
    }
    if (previous && previous.fact.version !== fact.version) {
      return {
        observations: blocked(observations, 'conflict', '同一批可信回执报告了不同版本，请核对。', fact),
      };
    }
    batch.set(key, { fact, baseline: input.baseline || previous?.baseline });
  }

  const known = new Map(observations.facts.map((fact) => [factKey(fact), fact]));
  let pending = observations.pending;
  for (const [key, { fact, baseline }] of batch) {
    if (!known.has(key) && observations.baselined && !baseline) pending = true;
    known.set(key, fact);
  }
  if (known.size > MAX_FACTS) return capacity();
  return { observations: { ...observations, baselined: true, facts: [...known.values()], pending } };
}

function normalizeReport(value) {
  if (!text(value, MAX_EVIDENCE)) return '';
  const normalized = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  return normalized.length <= MAX_EVIDENCE ? normalized : '';
}

/** Settle once per proposed continuation and merge all three fields. The host
 * checks observations.issue first, then pauses at stalls >= 2. An issue keeps the
 * stall count and checkpoint intact. Pending observation credit is consumed here.
 * A free-text report has no trusted item binding. It can count only before an
 * adapter registers its first snapshot and when no tool checks are configured.
 * Resume resets stalls but retains deduplication history. The host discards any
 * unsettled credit from an invalidated run before resuming.
 */
export function progress(g) {
  const observations = g.observations ?? null;
  const checkpoint = g.checkpoint ?? '';
  const prior = { stalls: g.stalls ?? 0, checkpoint, observations };
  if (observations?.issue) return prior;

  if (observations?.baselined || validateChecks(g.checks).some((check) => check.kind === 'tool')) {
    return {
      ...prior,
      stalls: observations?.pending ? 0 : prior.stalls + 1,
      observations: observations && { ...observations, pending: false },
    };
  }

  const report = normalizeReport(g.progress);
  if (!report) return { ...prior, stalls: prior.stalls + 1 };

  const state = observations ?? emptyObservations();
  const reports = new Set(state.reports);
  const lastReport = normalizeReport(checkpoint);
  if (lastReport) reports.add(lastReport);
  const isNew = !reports.has(report);
  reports.add(report);
  if (reports.size > MAX_REPORTS) {
    return {
      ...prior,
      observations: blocked(
        state,
        'report-capacity',
        `文字进展达到容量上限（${MAX_REPORTS} 项），请核对记录。`,
      ),
    };
  }
  return {
    stalls: isNew ? 0 : prior.stalls + 1,
    checkpoint: report,
    observations: { ...state, reports: [...reports] },
  };
}

function assessment(source, reason = '') {
  return { ok: reason === '', reason, manual: source === 'manual', source };
}

/** Evaluate a completion candidate after the host's generic settlement checks.
 * The host calls its read-only verifier and supplies the returned object here.
 * The verifier must bind its opaque version and each passed id to the current
 * artifact and check scope. This function has no independent artifact version.
 * Self-check requires two bounded, nonblank strings. Explicit tool checks all
 * require trusted passes. Manual means every other requirement is satisfied and
 * user confirmation is still due. Only the host can authorize that confirmation.
 */
export function assess(g, candidate, verification) {
  if (!record(candidate) || !text(candidate.result, 4000) || !text(candidate.evidence, MAX_EVIDENCE)) {
    return assessment(
      'candidate',
      '交付和依据须各自非空，长度上限分别为 4000 和 1200 字符。超长时请给出工件引用。',
    );
  }
  let checks;
  try {
    checks = validateChecks(g.checks);
  } catch (error) {
    return assessment('configuration', error.message);
  }
  const issue = g.observations?.issue;
  if (issue) {
    const reason = text(issue.reason, MAX_EVIDENCE) ? issue.reason : '可信观察状态异常，请核对记录。';
    return assessment('observation', reason);
  }
  if (verification?.failed !== undefined && verification.failed !== false) {
    return assessment('tool', '可信工具核验报告失败或异常，请核对回执。');
  }
  // Self-reported items constrain completion but never satisfy a host check.
  if (g.needsIntegration) return assessment('items', '主代理须汇总子任务结果并更新完整验收清单。');
  let items;
  try {
    items = validateItems(g.items);
  } catch (error) {
    return assessment('items', error.message);
  }
  const pending = items.filter((item) => !item.done);
  if (pending.length)
    return assessment('items', `必需清单尚未完成（${pending.map((item) => item.id).join('、')}）。`);
  if (!checks.length) return assessment('self');

  const tools = checks.filter((check) => check.kind === 'tool');
  if (tools.length) {
    if (
      !record(verification) ||
      !identifier(verification.version) ||
      !Array.isArray(verification.passed) ||
      verification.passed.length > MAX_CHECKS
    ) {
      return assessment('tool', '缺少带有效工件版本的可信工具核验。');
    }
    const passed = new Set(verification.passed);
    if ([...passed].some((id) => !identifier(id)))
      return assessment('tool', '可信工具核验的验收项 id 无效。');
    const missing = tools.filter((check) => !passed.has(check.id));
    if (missing.length)
      return assessment('tool', `缺少可信工具核验（${missing.map((check) => check.id).join('、')}）。`);
  }

  const manual = checks.filter((check) => check.kind === 'manual');
  if (manual.length)
    return assessment('manual', `等待人工验收（${manual.map((check) => check.id).join('、')}）。`);
  return assessment('tool');
}
