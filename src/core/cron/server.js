import {
  readFileSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export { createEngine } from './engine.js';
export const protocol = 1;
export function snapshot(directory, name, value) {
  const dest = join(directory, name);
  const tmp = dest + '.' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, dest);
  const dir = openSync(directory, 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function startCron({ agentDir, clock = Date.now, createEngine, capabilities }) {
  const directory = join(agentDir, 'integrations', 'cron');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const marker = 'maintenance.json';
  let maintenance = null;
  try {
    maintenance = JSON.parse(readFileSync(join(directory, marker), 'utf8')).updateId;
    if (!maintenance) throw new Error('Invalid maintenance state');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  let busy = 0,
    closed = false,
    heartbeat = clock();
  const id = randomUUID();
  const writable = () => !closed && (capabilities?.ownsLock?.() ?? true);
  const pending = () => Math.max(busy, engine.activeExecutions?.() ?? 0) + (capabilities?.pendingSubmissions?.() ?? 0);
  function status() {
    return { id, maintenance, busy: pending(), heartbeat, ready: writable() };
  }
  const active = () => writable() && !maintenance;
  const engine = createEngine({
    agentDir,
    directory,
    active,
    writable,
    capabilities,
    clock,
    persist: (value) => {
      if (!writable()) throw new Error('Cron owner stopped');
      snapshot(directory, 'state.json', value);
    },
  });
  async function run(fn) {
    if (!active()) throw Object.assign(new Error('Maintenance'), { status: 503 });
    busy++;
    try {
      return await fn();
    } finally {
      busy--;
    }
  }
  function tick() {
    heartbeat = clock();
    if (active()) return run(engine.tick).catch(engine.failure);
  }
  const timer = setInterval(tick, 1000);
  timer.unref();
  return {
    tick,
    async call(action, input = {}, source) {
      if (action === 'drainStatus') return status();
      if (action === 'health') return { ...engine.health(), ...status() };
      if (maintenance && ['list', 'get', 'listNotices', 'history'].includes(action)) {
        const data = await engine.call(action, input, source);
        return { ...data, health: { ...engine.health(), maintenance } };
      }
      if (action === 'beginDrain' || action === 'endDrain') {
        const { updateId } = input;
        if (!writable()) throw new Error('Lost owner');
        if (typeof updateId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(updateId))
          throw new Error('Invalid update ID');
        if (maintenance && updateId !== maintenance) throw new Error('Different update in progress');
        if (action === 'beginDrain') {
          if (!maintenance) snapshot(directory, marker, { updateId });
          maintenance = updateId;
        } else {
          if (!maintenance || pending()) throw new Error('No matching idle update');
          unlinkSync(join(directory, marker));
          const fd = openSync(directory, 'r');
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          maintenance = null;
        }
        return status();
      }
      return run(() => engine.call(action, input, source));
    },
    stop() {
      closed = true;
      clearInterval(timer);
      engine.stop?.();
    },
  };
}
