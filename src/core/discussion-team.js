import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assess } from '../hybrid.js';
import { inventory, selectWorker } from '../policy.js';
import { bounded, catalog } from '../router.js';
import { snapshot } from '../telemetry.js';

const roles = new Set(['review', 'investigate', 'plan', 'research']);
const fields = ['id', 'role', 'prompt', 'description'];
const plans = new WeakMap();
const text = value => typeof value === 'string' && Boolean(value.trim());
const fullId = model => model.provider + '/' + model.id;
const modelId = choice => choice.model.slice(0, choice.model.lastIndexOf(':'));
const effort = choice => choice.model.slice(choice.model.lastIndexOf(':'));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sessionOf = ctx => ctx.sessionManager?.getSessionId?.();

function readSeats(seats) {
  if (!Array.isArray(seats) || seats.length < 2 || seats.length > 4) {
    throw new Error('Expected two to four team seats');
  }
  const roster = Array.from(seats, seat => {
    if (!seat || typeof seat !== 'object' || 'model' in seat || 'resume' in seat ||
        Reflect.ownKeys(seat).length !== fields.length || !fields.every(key => Object.hasOwn(seat, key)) ||
        !text(seat.id) || !text(seat.prompt) || typeof seat.description !== 'string' || !roles.has(seat.role)) {
      throw new Error('Expected a new, configured read-only team seat');
    }
    const { id, role, prompt, description } = seat;
    return { id, role, prompt, description };
  });
  if (new Set(roster.map(seat => seat.id)).size !== roster.length) throw new Error('Duplicate team seat ID');
  return roster;
}

function authorize(ctx, roster, policy, permitted) {
  for (const role of new Set(roster.map(seat => seat.role))) {
    if (!Object.hasOwn(policy.roles, role)) throw new Error('Expected a new, configured read-only team seat');
    const allowed = permitted?.(role, ctx);
    if (allowed instanceof Promise) void allowed.catch(() => {});
    if (allowed !== true) throw new Error('Team role is not authorized');
  }
}

function scopeKey(scope, target) {
  if (!scope.length) return null;
  const entries = scope.filter(({ model }) => !target || fullId(model) === target);
  return [...new Set(entries.map(({ model, thinkingLevel }) => JSON.stringify([fullId(model), thinkingLevel || null])))].sort();
}

async function withInventory(ctx, seats, options, assignment, use) {
  const { config, supported, permitted, distinct = false, hostFamily, avoidFamily, signal } = options ?? {};
  const policy = config?.policy;
  if (config?.version !== 2 || !policy || policy.enabled === false ||
      !Object.values(policy.models).every(spec => text(spec.family))) {
    throw new Error('Expected an enabled v2 team policy');
  }
  if (typeof supported !== 'function' || typeof distinct !== 'boolean' ||
      [hostFamily, avoidFamily].some(family => family !== undefined && !text(family))) {
    throw new Error('Invalid team options');
  }
  const signals = [ctx.signal, signal].filter(Boolean);
  const parent = signals.length ? AbortSignal.any(signals) : undefined;
  const deadline = performance.now() + config.timeoutMs;
  try {
    return await bounded({ signal: parent }, config.timeoutMs, async active => {
      const check = () => {
        active.throwIfAborted();
        if (performance.now() >= deadline) throw new DOMException('Team planning timed out', 'TimeoutError');
      };
      const roster = readSeats(seats);
      const inspected = assignment ? roster.filter(seat => seat.id === assignment.id) : roster;
      if (!inspected.length) throw new Error('Team plan is stale');
      const target = assignment && modelId(assignment);
      const scopedModels = ctx.scopedModels ?? [];
      const scope = scopeKey(scopedModels, target);
      const session = sessionOf(ctx);
      const policyKey = digest(config);
      const liveMagpie = policy.liveMagpie;
      const source = ctx.modelRegistry;
      authorize(ctx, inspected, policy, permitted);
      check();

      const ids = new Set(target ? [target] : Object.values(policy.models).map(spec => spec.model));
      const literals = new Set();
      const modelRegistry = {
        async getAvailableOfType(type, provider, opts) {
          const models = await source.getAvailableOfType(type, provider, opts);
          check();
          return models.filter(model => {
            // Pi virtual routes can choose a different physical provider on each request.
            // A worker must have a stable, inspectable catalog ID for cost and attribution.
            if (model?.provider !== provider || model.api === 'pi-virtual') return false;
            const id = fullId(model);
            literals.add(id);
            return ids.has(id) && model.available !== false && model.enabled !== false && model.disabled !== true;
          });
        },
        find: (provider, id) => literals.has(provider + '/' + id) || source.find?.(provider, id),
      };
      const catalogConfig = target ? {
        selectors: [], choices: config.choices.filter(choice => choice.model === target),
      } : config;
      const { entries } = await catalog({ scopedModels, modelRegistry }, catalogConfig, supported, active);
      check();
      const live = liveMagpie ? await snapshot(active) : {};
      check();
      const pool = new Map([...inventory(config, entries, live)].filter(([, entry]) =>
        entry.kind === 'plan' || entry.kind === 'free'));
      const collisions = new Set();
      for (const entry of pool.values()) {
        check();
        for (const level of entry.levels) {
          if (modelRegistry.find(entry.model.provider, entry.model.id + ':' + level)) collisions.add(entry.id + ':' + level);
        }
      }
      authorize(ctx, inspected, config.policy, permitted);
      if (policyKey !== digest(config) || source !== ctx.modelRegistry || session !== sessionOf(ctx) ||
          !isDeepStrictEqual(roster, readSeats(seats)) || !isDeepStrictEqual(scope, scopeKey(ctx.scopedModels ?? [], target))) {
        throw new Error('Team inputs changed during planning');
      }
      // The visual fallback pool is optional for policies that only configure discussion roles.
      const routing = policy.roles.visual ? config : {
        ...config, policy: { ...policy, roles: { ...policy.roles, visual: ['', '', ''] } },
      };
      const registry = { find: (provider, id) => collisions.has(provider + '/' + id) };
      const observe = seat => ({ ...seat, task: assess(seat, seat.role),
        avoid: seat.role === 'review' ? (avoidFamily ?? hostFamily) : undefined });
      const result = use({ roster, inspected, routing, pool, observe, registry, hostFamily, distinct,
        scope, session, policyKey, avoidFamily, collisions });
      check();
      return result;
    });
  } catch (error) {
    if (parent?.aborted) throw new DOMException('Team planning cancelled', 'AbortError');
    if (error instanceof Error) throw error;
    throw new Error('Team planning failed');
  }
}

// With N seats, a choice below the first N families can be replaced by an
// earlier family unused by the other N−1 seats. Keep production rank order.
function alternatives(config, pool, seat, baseline, registry, count) {
  if (!baseline) return [];
  const suffix = effort(baseline);
  const { price } = baseline;
  const remaining = new Map([...pool].filter(([, entry]) => entry.price === price && entry.family !== seat.avoid));
  const sameEffort = { find: (provider, id) => !id.endsWith(suffix) || registry.find(provider, id) };
  const ranked = [];
  while (ranked.length < count) {
    const choice = selectWorker(config, remaining, seat.role, seat.task, seat.avoid, sameEffort);
    if (!choice) break;
    ranked.push({ model: choice.model, family: choice.family, price });
    for (const [alias, entry] of remaining) {
      if (entry.family === choice.family) remaining.delete(alias);
    }
  }
  return ranked;
}

function build({ roster, routing, pool, observe, registry, hostFamily, distinct, scope, session, policyKey, avoidFamily, collisions }) {
  const prices = new Map([...pool.values()].map(entry => [entry.id, entry.price]));
  const baselines = new Set();
  const choices = roster.map(input => {
    const seat = observe(input);
    const ordinary = selectWorker(routing, pool, seat.role, seat.task, seat.avoid, registry);
    if (ordinary) baselines.add(ordinary.family);
    const baseline = ordinary && { ...ordinary, price: prices.get(modelId(ordinary)) };
    return alternatives(routing, pool, seat, baseline, registry, roster.length);
  });
  if (choices.some(row => !row.length)) throw new Error('Team planning failed (no-complete-assignment)');

  let best, families = 0;
  const selected = [];
  function search(index) {
    if (index === choices.length) {
      const coverage = new Set(selected.map(choice => choice.family)).size;
      if (coverage > families) {
        families = coverage;
        best = selected.slice();
      }
      return;
    }
    for (const choice of choices[index]) {
      selected.push(choice);
      search(index + 1);
      selected.pop();
    }
  }
  search(0);
  if (distinct && families < roster.length) throw new Error('Team planning failed (distinct-unavailable)');
  const plan = {
    assignments: best.map((choice, index) => ({ id: roster[index].id, role: roster[index].role, ...choice })),
    families,
    baselineFamilies: baselines.size,
    hostRepeats: best.filter(choice => choice.family === hostFamily).length,
  };
  const candidates = [...pool.values()].map(({ id, family, price, levels, image, model }) =>
    [id, family, price, levels, image, model.contextWindow]);
  const fingerprint = digest([roster, session, scope, policyKey, distinct, hostFamily, avoidFamily, candidates, [...collisions]]);
  return { plan, fingerprint, session, rosterKey: digest(roster) };
}

export async function planTeam(ctx, seats, options) {
  const original = await withInventory(ctx, seats, options, undefined, build);
  const plan = structuredClone(original.plan);
  plans.set(plan, original);
  return plan;
}

function originalPlan(plan) {
  const original = plans.get(plan);
  if (!original) throw new Error('Unknown team plan');
  if (!isDeepStrictEqual(plan, original.plan)) throw new Error('Team plan is stale');
  return original;
}

// Recheck the original in-process plan before the first dispatch.
export async function validateTeam(ctx, seats, plan, options) {
  const original = originalPlan(plan);
  return withInventory(ctx, seats, options, undefined, state => {
    originalPlan(plan);
    const current = build(state);
    if (original.fingerprint !== current.fingerprint || !isDeepStrictEqual(original.plan, current.plan)) {
      throw new Error('Team plan is stale');
    }
    return true;
  });
}

// Resume and steer keep the original child assignment. The caller binds the child session ID.
export async function validateSeat(ctx, seats, plan, seatId, options) {
  const original = originalPlan(plan);
  const assignment = original.plan.assignments.find(seat => seat.id === seatId);
  if (!assignment) throw new Error('Unknown team seat');
  return withInventory(ctx, seats, options, assignment, ({ roster, inspected, session, observe, pool, routing, registry }) => {
    originalPlan(plan);
    if (original.session !== session || original.rosterKey !== digest(roster)) throw new Error('Team plan is stale');
    const { role, task, avoid } = observe(inspected[0]);
    const fixed = new Map([...pool].filter(([, entry]) => entry.id === modelId(assignment) &&
      entry.price === assignment.price && entry.family === assignment.family && entry.family !== avoid));
    const exact = { find: (provider, id) => provider + '/' + id !== assignment.model || registry.find(provider, id) };
    if (!selectWorker(routing, fixed, role, task, avoid, exact)) throw new Error('Team seat is stale');
    return true;
  });
}
