// Synchronous, session-local Pi Web handshake. No service discovery by URL or process globals.
import { registerGoalV3 } from './goal-v3.js';

const channels = ['pi-web.goal-control.v1', 'pi-agent-router.goal-control.v1'];
// The Web app is single-owner; the SDK confirmation dialog is the user-only proof.
const sessionPrincipal = (ctx) => ctx.sessionManager.getSessionId();
export function registerManagedGoal(pi) {
  let bridge;
  let epoch = 0;
  let unsubscribe;
  pi.on('session_start', (_, ctx) => {
    unsubscribe?.();
    unsubscribe = undefined;
    bridge = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    for (const channel of channels) {
      let accepting = true;
      let checking = false;
      try {
        pi.events?.emit(channel, {
          sessionId,
          accept(control) {
            if (!accepting || bridge || checking || !control) return;
            checking = true;
            try {
              if (
                typeof control.then === 'function' ||
                !['activeInput', 'hasChildren', 'subscribeStop'].every(
                  (key) => typeof control[key] === 'function',
                )
              )
                return;
              const off = control.subscribeStop(() => {
                epoch++;
              });
              if (typeof off !== 'function') return;
              unsubscribe = off;
              bridge = control;
            } finally {
              checking = false;
            }
          },
        });
      } finally {
        // A retained callback must stay closed even during the legacy emit.
        accepting = false;
      }
      if (bridge) break;
    }
  });
  function resolveHost(ctx) {
    if (!bridge) return undefined;
    const channel = bridge;
    // bindAttempts is only offered while the transport is idle. Capture the handle before start.
    const bindAttempts = channel.bindAttempts;
    const recall = channel.stopAndRecall;
    return {
      enabled: true,
      measured: typeof bindAttempts === 'function',
      bindAttempts,
      enter: channel.enter,
      canTime:
        typeof channel.enter === 'function' &&
        typeof recall === 'function' &&
        typeof bindAttempts === 'function',
      activeInput: channel.activeInput,
      hasChildren: channel.hasChildren,
      childCount: channel.childCount,
      childUsage: channel.childUsage,
      registerPanel: channel.registerPanel,
      subscribeStop: channel.subscribeStop,
      stopEpoch: () => epoch,
      principal: (c) => (c.hasUI && typeof c.ui?.confirm === 'function' ? sessionPrincipal(c) : undefined),
      requireDialog: true,
      stop() {
        if (recall) {
          try {
            Promise.resolve(recall()).catch(() => ctx.abort());
          } catch {
            ctx.abort();
          }
        } else ctx.abort();
      },
    };
  }
  registerGoalV3(pi, { resolveHost });
  pi.on('session_shutdown', () => {
    unsubscribe?.();
    unsubscribe = undefined;
    bridge = undefined;
    epoch++;
  });
}
