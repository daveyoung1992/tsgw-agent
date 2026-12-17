// v2 keeps routing authority in a local, user-controlled policy. The classifier
// never sees model names, provider credentials, budgets or tools.
const effort = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const names = value => Array.isArray(value) && value.every(s => typeof s === 'string' && s.length > 0);
const inRange = (v, min, max) => Number.isInteger(v) && min <= v && v <= max;
const words = s => s.trim().split(/\s+/).filter(Boolean);

export function parsePolicy(raw) {
  const { models, roles, selectors, reserve, timeoutMs, classificationMs, preferences = {} } = raw;
  if (!inRange(timeoutMs, 500, 60000) || !inRange(classificationMs, 100, timeoutMs) ||
      !names(selectors) || !inRange(selectors.length, 1, 6) || !roles?.['general-purpose'] ||
      !models || !inRange(Object.keys(models).length, 1, 64)) throw Error('Invalid routing policy');
  const choices = [];
  for (const [alias, spec] of Object.entries(models)) {
    if (!/^[a-z0-9-]+$/.test(alias) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+$/.test(spec.model) ||
        !spec.family || !names(spec.plans) || !names(spec.free) || !names(spec.levels) ||
        !spec.levels.length || !spec.levels.every(l => effort.includes(l)) ||
        (spec.fallback && !['mixed','metered'].includes(spec.fallback)) ||
        choices.some(c => c.model === spec.model)) throw Error('Invalid model definition');
    choices.push({ model: spec.model, thinking: spec.levels.at(-1), when: alias });
  }
  for (const pool of [...Object.values(roles), reserve]) {
    if (!Array.isArray(pool) || pool.length !== 3) throw Error('Expected three difficulty bands');
    for (const row of pool) for (const token of words(row)) {
      const [alias, level, extra] = token.split(':');
      if (!Object.hasOwn(models, alias) || !models[alias].levels.includes(level) || extra !== undefined)
        throw Error('Invalid model/level pair');
    }
  }
  if (selectors.some(k => !Object.hasOwn(models, k) || models[k].fallback)) throw Error('Invalid selector');
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw Error('Invalid preferences');
  for (const key of ['longContext', 'vision']) {
    const alias = preferences[key];
    if (alias !== undefined && (typeof alias !== 'string' || !Object.hasOwn(models, alias))) {
      throw Error(`Invalid preferences.${key} model alias`);
    }
  }
  if (preferences.minContext !== undefined && !inRange(preferences.minContext, 1, Number.MAX_SAFE_INTEGER)) {
    throw Error('Invalid preferences.minContext: expected a positive integer');
  }
  return { version: 2, policy: raw, choices, timeoutMs, selectors: selectors.map(k => models[k].model) };
}

function service(spec, quotas) {
  for (const [kind, sources, price] of [['plan',spec.plans,0], ['free',spec.free,2]]) {
    const known = sources.map(p => quotas[p]).filter(q => q?.remaining > 0);
    const best = known.sort((a,b) => b.remaining - a.remaining)[0];
    if (best) return { kind, price, remaining: best.remaining, resetAt: best.resetAt };
    if (sources.some(p => quotas[p]?.remaining == null)) return { kind, price: price + 1, remaining: null };
  }
  if (spec.fallback) return { kind: spec.fallback, price: spec.fallback === 'mixed' ? 4 : 5, remaining: null };
}

export function inventory(config, entries, telemetry) {
  const pool = new Map();
  const { quotas = {}, models = {} } = telemetry;
  const online = Object.keys(models).length > 0;
  for (const [alias, spec] of Object.entries(config.policy.models)) {
    const entry = entries.get(spec.model);
    const magpie = spec.model.startsWith('magpie/');
    const live = magpie ? models[spec.model.slice('magpie/'.length)] : undefined;
    if (!entry || (magpie && online && !live?.tools)) continue;
    const levels = entry.levels.filter(l => spec.levels.includes(l) &&
      (!live?.levels.length || live.levels.includes(l === 'off' ? 'none' : l)));
    const access = service(spec, quotas);
    if (!levels.length || !access) continue;
    const image = entry.model.input.includes('image') && (!live || live.image);
    pool.set(alias, { alias, ...entry, levels, image, family: spec.family, id: spec.model, ...access });
  }
  return pool;
}

function rank(entry, order, avoid, method, now) {
  // Service category dominates. Within it, prefer the role's specialist and
  // a different reviewer, then account for a tight window or imminent renewal.
  const r = entry.remaining;
  const tight = r == null ? 0 : r < 5 ? 35 : r < 15 ? 12 : 0;
  const expiring = r > 30 && entry.resetAt > now && entry.resetAt - now < 3600000 ? 6 : 0;
  return 1000 * entry.price + order * 10 + (entry.family === avoid ? 80 : 0) + tight - expiring +
    (method === 'select' ? 0 : Math.min(8, (100 - (r ?? 50)) / 12));
}

export function selectorPool(config, pool) {
  const now = Date.now();
  return config.policy.selectors.map((id, i) => {
    const entry = pool.get(id);
    if (!entry?.levels.includes('low')) return null;
    return { ...entry, score: rank(entry, i, null, 'select', now) };
  }).filter(Boolean).sort((a,b) => a.score - b.score);
}

export function familyFor(config, modelId) {
  const match = Object.values(config.policy.models).find(spec => modelId === spec.model || modelId?.startsWith(spec.model + ':'));
  return match?.family ?? modelId?.match(/(?:^|[/\-])(gpt|glm|kimi|minimax|deepseek|claude)(?=[-/.]|$)/i)?.[1]?.toLowerCase();
}

export function selectWorker(config, pool, role, task, avoid, registry) {
  const { roles, reserve, preferences = {} } = config.policy;
  const band = task.risk === 'high' || task.difficulty >= 4 ? 2 : task.difficulty <= 2 ? 0 : 1;
  const now = Date.now();
  const options = [];
  // Promote a simple job when the cheap specialists are unavailable, never
  // move a difficult job down to a weak pool to fit a quota.
  const tiers = roles[role].slice(band);
  if (task.vision && role !== 'visual') tiers.push(...roles.visual.slice(band));
  tiers.push(reserve[band]);
  const preferred = task.vision ? preferences.vision : task.longContext ? preferences.longContext : undefined;
  const minContext = preferences.minContext ?? 400_000;
  let index = 0;
  for (const token of tiers.flatMap(words)) {
    const order = index++;
    const [alias, level] = token.split(':');
    const item = pool.get(alias);
    if (!item || (task.vision && !item.image) || (task.longContext && !(item.model.contextWindow >= minContext))) continue;
    const target = task.reasoning === 'high' || band === 2 ? 'high' : level;
    const thinking = item.levels.find(l => effort.indexOf(l) >= effort.indexOf(target)) ?? item.levels.at(-1);
    if (band === 2 && effort.indexOf(thinking) < effort.indexOf('high')) continue;
    if (registry.find?.(item.model.provider, item.model.id + ':' + thinking)) continue;
    const score = rank(item, order, avoid, 'worker', now) - (alias === preferred && band < 2 ? 55 : 0);
    options.push({ score, model: item.id + ':' + thinking, family: item.family, service: item.kind,
      remaining: item.remaining, crossFamily: Boolean(avoid && item.family !== avoid) });
  }
  return options.sort((a,b) => a.score - b.score)[0];
}
