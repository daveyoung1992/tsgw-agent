const maxItems = 32;
const id = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[^\\s\\x00-\\x1f\\x7f]+$' };
const title = { type: 'string', minLength: 1, maxLength: 240 };
const evidence = { type: 'string', maxLength: 1200 };

// Optional on update_goal. The full snapshot makes omissions detectable.
export const itemSchema = {
  type: 'array',
  description:
    'For multi-step goals, list all required deliverables. Keep every existing id and title. Each done item needs concrete evidence. After delegation, verify all results and submit the full list.',
  maxItems,
  items: {
    type: 'object',
    properties: { id, title, done: { type: 'boolean' }, evidence },
    required: ['id', 'title', 'done'],
    additionalProperties: false,
  },
};

const validId = new RegExp(id.pattern, 'u');
const accepted = (item) => item.done === true && typeof item.evidence === 'string' && !!item.evidence.trim();

export function validateItems(items = []) {
  if (!Array.isArray(items) || items.length > maxItems)
    throw TypeError(`Goal 清单必须是至多 ${maxItems} 项的数组。`);
  const ids = new Set();
  for (const item of items) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some((key) => !Object.hasOwn(itemSchema.items.properties, key)) ||
      typeof item.id !== 'string' ||
      item.id.length > id.maxLength ||
      !validId.test(item.id) ||
      typeof item.title !== 'string' ||
      !item.title.trim() ||
      item.title.length > title.maxLength ||
      typeof item.done !== 'boolean' ||
      (item.evidence !== undefined &&
        (typeof item.evidence !== 'string' || item.evidence.length > evidence.maxLength))
    )
      throw TypeError('Goal 清单项需要有效的 id、title、done 和可选的 evidence。');
    if (ids.has(item.id)) throw TypeError(`Goal 清单 id 重复（${item.id}）。`);
    if (item.done && !accepted(item)) throw TypeError(`Goal 清单项 ${item.id} 完成时必须提供验收证据。`);
    ids.add(item.id);
  }
  return items;
}

export function updateItems(g, input) {
  if (input.items === undefined) return {};
  const items = validateItems(input.items).map((item) => ({
    id: item.id,
    title: item.title.trim(),
    done: item.done,
    ...(item.evidence?.trim() ? { evidence: item.evidence.trim() } : {}),
  }));
  const titles = new Map(items.map((item) => [item.id, item.title]));
  for (const old of validateItems(g.items)) {
    if (titles.get(old.id) !== old.title.trim())
      throw Error(`请保留全部 Goal 清单项及原有标题，缺失或变更了 ${old.id}。`);
  }
  return { items };
}

const count = (n) => Number.isSafeInteger(n) && n >= 0;

// Sample the preceding active interval once per snapshot. Keep a high-water
// mark across a clock rollback, even if updatedAt itself moves backwards.
export function trackTime(g, patch, nowMs) {
  if (!count(nowMs)) throw TypeError('Goal 采样时间无效。');
  if (patch.id && patch.id !== g?.id) g = null;
  // Old snapshots and detached sessions have no observed start for this interval.
  const since = g?.status === 'active' && count(g.activeSince) ? g.activeSince : nowMs;
  const sample = Math.max(since, nowMs);
  const elapsedMs = (g?.elapsedMs ?? 0) + (sample - since);
  if (!count(elapsedMs)) throw TypeError('Goal 累计时间无效。');
  return { elapsedMs, activeSince: (patch.status ?? g?.status) === 'active' ? sample : null };
}

// meter validates the response and normalizes raw Responses input. Pi usage
// can also supply separate cache counts. Never show partial sums after a gap.
export function tokenPatch(g, usage) {
  const unknown = { inputTokens: null, outputTokens: null };
  const first = g.inputTokens === undefined && g.outputTokens === undefined && !g.used && !g.unknown;
  if (!first && (!count(g.inputTokens) || !count(g.outputTokens))) return unknown;
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage ?? {};
  if (![input, output, cacheRead, cacheWrite].every(count)) return unknown;
  const inputTokens = (g.inputTokens ?? 0) + input + cacheRead + cacheWrite;
  const outputTokens = (g.outputTokens ?? 0) + output;
  if (!count(inputTokens + outputTokens)) return unknown;
  return { inputTokens, outputTokens };
}

export function goalView(g, nowMs, children = 0) {
  if (!g || g.schema !== 3 || g.status === 'cleared') return null;
  const items = (g.items ?? []).map((item) => {
    const done = accepted(item);
    return { id: item.id, title: item.title, done, percent: done ? 100 : null };
  });
  return {
    id: g.id,
    revision: g.contentRevision,
    objective: g.objective,
    status: g.status,
    reason: g.reason,
    progress: g.progress,
    result: g.result,
    elapsedMs: trackTime(g, {}, nowMs).elapsedMs,
    items,
    percent: items.length
      ? Math.round((100 * items.filter((item) => item.done).length) / items.length)
      : null,
    inputTokens: g.inputTokens ?? null,
    outputTokens: g.outputTokens ?? null,
    children: count(children) ? children : 0,
  };
}
