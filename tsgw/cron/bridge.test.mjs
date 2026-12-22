import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { createJiti } from 'jiti';
const { attachCron } = await createJiti(import.meta.url).import('./bridge.ts');
test('ordinary bus binds the actual session, rejects drain and stale handles', async () => {
  const bus = createEventBus();
  let control,
    session = { sessionId: 'first', cwd: '/project' };
  attachCron(
    bus,
    () => session,
    async (action, input, source) => ({ action, source }),
  );
  for (const sessionId of ['wrong', 'first']) {
    assert.equal(control, undefined);
    bus.emit('pi-web.cron-control.v1', { sessionId, accept: (fn) => (control = fn) });
  }
  assert.equal((await control('pause', { sessionId: 'fake' })).source.sessionId, 'first');
  await assert.rejects(control('beginDrain', {}));
  session = undefined;
  await assert.rejects(control('list', {}));
});
