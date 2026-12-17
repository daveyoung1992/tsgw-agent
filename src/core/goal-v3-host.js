// Explicit, per-session capabilities. No process-wide transport or SDK hooks.
export function createGoalHost({ onRecalled, input, children, authorize, transport = false } = {}) {
  let wrapper,
    session,
    permit,
    pending,
    closed = false;
  const recalled = [];
  const host = {
    recalled,
    attach(web) {
      wrapper = web;
      session = web.inner;
    },
    attachSession(sdk) {
      session = sdk;
    },
    get stopping() {
      return Boolean(pending);
    },
    get idle() {
      return pending ?? Promise.resolve();
    },
    get canTime() {
      return !closed && !!wrapper && !!onRecalled && transport && !!input;
    },
    get measured() {
      return transport;
    },
    activeInput: input ?? (() => false),
    hasChildren: children,
    principal: authorize,
    close() {
      closed = true;
      permit = undefined;
    },
    bindAttempts(check) {
      if (closed || permit) throw Error('传输控制器不可用。');
      permit = check;
      return () => {
        if (permit === check) permit = undefined;
      };
    },
    // Capture a function per run. Calls retained after a new run starts must stay rejected.
    capture() {
      const gate = permit;
      return (send, signal) => {
        signal?.throwIfAborted();
        if (closed || !gate || gate !== permit || !gate())
          throw new DOMException('Goal request denied', 'AbortError');
        return send();
      };
    },
    sendAttempt(send, signal) {
      return host.capture()(send, signal);
    },
    stop(ctx) {
      if (pending) return;
      const warn = () => {
        try {
          ctx.ui?.notify?.('未能确认队列交还，请核查待发消息。', 'warning');
        } catch {}
      };
      function fallback() {
        let items;
        try {
          items = session?.clearQueue();
        } finally {
          ctx.abort();
        }
        return items;
      }
      let result;
      try {
        result = wrapper
          ? Promise.resolve(wrapper.send({ type: 'abort' })).catch(() => {
              warn();
              return fallback();
            })
          : fallback();
      } catch {
        warn();
        if (wrapper) result = fallback();
      }
      pending = Promise.resolve(result)
        .then((items) => {
          if (items && (items.steering?.length || items.followUp?.length || items.images?.length)) {
            recalled.push(items);
            return onRecalled?.(items);
          }
        })
        .catch(warn)
        .finally(() => {
          pending = undefined;
        });
    },
  };
  return host;
}
