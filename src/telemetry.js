const TTL_MS = 120_000;
const TIMEOUT_MS = 1_800;
const endpoints = [
  ['quotas', '/magpie/quotas', parseQuotas],
  ['models', '/models', parseModels],
];

let session;

function gatewayBaseUrl() {
  const value = process.env.MAGPIE_BASE_URL;
  // Check the raw path and authority before URL parsing can normalize them.
  if (!value || !/^https:\/\/[^/\\@?#%\s\p{Cc}]+(?<!:)\/v1\/?$/u.test(value)) return null;
  try {
    return `${new URL(value).origin}/v1`;
  } catch {
    return null;
  }
}

function resetTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function parseQuotas(rows, now) {
  const providers = new Map();
  let expiresAt = now + TTL_MS;
  for (const row of rows) {
    const provider = row?.provider;
    if (typeof provider !== 'string' || !provider) continue;
    if (!providers.has(provider)) providers.set(provider, { remaining: null, resetAt: null });
    if (row.error || !Array.isArray(row.windows)) continue;

    let tightest;
    let expired = false;
    for (const window of row.windows) {
      // Some subscriptions (Codex Pro Lite) mark the only weekly window
      // credits=true. An auxiliary balance beside normal windows is not a cap.
      if (!window || window.aside || window.unlimited ||
          (window.credits && row.windows.length > 1)) continue;
      if (provider === 'workbuddy' && window.name !== 'Total credits') continue;
      // Magpie reports remaining as a percentage even when limit is in credits.
      const { remaining } = window;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
      const resetAt = resetTime(window.resetsAt);
      if (resetAt !== null && resetAt <= now) expired = true;
      if (resetAt !== null && resetAt > now) expiresAt = Math.min(expiresAt, resetAt);
      if (!tightest || remaining < tightest.remaining) tightest = { remaining, resetAt };
    }
    if (expired || !tightest) continue;
    const best = providers.get(provider).remaining;
    if (best === null || tightest.remaining > best) providers.set(provider, tightest);
  }
  return { data: Object.fromEntries(providers), expiresAt };
}

function parseModels(rows, now) {
  const models = new Map();
  for (const row of rows) {
    if (typeof row?.id !== 'string') continue;
    const id = row.id.replace(/^magpie\//, '');
    if (!id) continue;
    const levels = Array.isArray(row.reasoning_levels) ? row.reasoning_levels :
      Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels.map(level => level?.effort) : [];
    models.set(id, {
      levels: [...new Set(levels.filter(level => typeof level === 'string' && level.length > 0))],
      image: Array.isArray(row.modalities?.input) && row.modalities.input.includes('image'),
      tools: row.tool_call === true,
    });
  }
  return { data: Object.fromEntries(models), expiresAt: now + TTL_MS };
}

function fresh(entry, now) {
  return entry && now >= entry.asOf && now < entry.expiresAt;
}

async function refresh(slot, key, url, parse) {
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const payload = await response.json();
    if (!Array.isArray(payload?.data) || signal.aborted) return;
    const asOf = Date.now();
    slot.entry = { ...parse(payload.data, asOf), asOf };
  } catch {
    // The other endpoint can still supply data.
  }
}

function waitForRefresh(pending, signal) {
  const done = Promise.all(pending);
  if (!signal) return done;
  return new Promise(resolve => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
    else done.then(finish);
  });
}

/** Read the two Magpie endpoints. Cancellation stops this caller's wait. */
export async function snapshot(signal) {
  const result = { quotas: {}, models: {}, asOf: null };
  const key = process.env.MAGPIE_GATEWAY_KEY?.trim();
  const baseUrl = gatewayBaseUrl();
  if (!key || !baseUrl) {
    session = undefined;
    return result;
  }
  if (key !== session?.key || baseUrl !== session.baseUrl) {
    session = { key, baseUrl, quotas: {}, models: {} };
  }
  if (signal?.aborted) return result;

  const active = session;
  const now = Date.now();
  const pending = [];
  for (const [name, path, parse] of endpoints) {
    const slot = active[name];
    if (fresh(slot.entry, now)) continue;
    slot.entry = undefined;
    slot.pending ??= refresh(slot, key, baseUrl + path, parse).finally(() => { slot.pending = null; });
    pending.push(slot.pending);
  }
  if (pending.length) await waitForRefresh(pending, signal);
  if (active !== session || key !== process.env.MAGPIE_GATEWAY_KEY?.trim() || baseUrl !== gatewayBaseUrl()) {
    return result;
  }

  const readAt = Date.now();
  for (const [name] of endpoints) {
    const entry = active[name].entry;
    if (!fresh(entry, readAt)) continue;
    result[name] = structuredClone(entry.data);
    result.asOf = result.asOf === null ? entry.asOf : Math.min(result.asOf, entry.asOf);
  }
  return result;
}
