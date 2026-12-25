import { isLoginPath, safeLoginDestination } from "./login-navigation";
import { readPiAccessAuth } from "./pi-access-auth";

/** One installation per root layout. Leave response bodies and stream reconnects to their owners. */
export function installAuthRecovery() {
  const { fetch, EventSource, XMLHttpRequest, location } = window;
  let active = true;
  let redirecting = false;
  let probe: AbortController | undefined;

  function protectedApi(input: string | URL): boolean {
    try {
      const url = new URL(input, document.baseURI);
      return url.origin === location.origin && /^\/api(?:\/|$)/.test(url.pathname) && !isLoginPath(url.pathname);
    } catch {
      return false;
    }
  }

  function canRecover() {
    return active && !redirecting && !isLoginPath(location.pathname);
  }

  function requireLogin() {
    if (!canRecover()) return;
    const next = safeLoginDestination(location.pathname + location.search + location.hash, location.origin);
    redirecting = true;
    location.replace("/login2?" + new URLSearchParams({ next }));
  }

  // EventSource hides HTTP status and headers. A failed probe is inconclusive.
  async function checkSession(event: Event) {
    if (event instanceof MessageEvent || !canRecover() || probe) return;
    const controller = new AbortController();
    probe = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const state = await readPiAccessAuth(controller.signal);
      if (!controller.signal.aborted && state.enabled && !state.authenticated) requireLogin();
    } catch {
      // Network failures and unavailable or invalid status responses must not interrupt work.
    } finally {
      clearTimeout(timeout);
      probe = undefined;
    }
  }

  const checkedFetch: typeof fetch = async (input, init) => {
    const response = await fetch.call(window, input, init);
    if (response.status === 401 && response.headers.get("X-Pi-Auth-Required") === "1"
      && protectedApi(input instanceof Request ? input.url : input)
      && (!response.url || protectedApi(response.url))) requireLogin();
    return response;
  };

  class CheckedEventSource extends EventSource {
    constructor(url: string | URL, options?: EventSourceInit) {
      super(url, options);
      if (protectedApi(this.url)) this.addEventListener("error", checkSession);
    }
  }

  // File uploads use XHR for progress events. Check both ends of a redirect as with fetch.
  class CheckedXHR extends XMLHttpRequest {
    private checkAuth = false;
    constructor() {
      super();
      this.addEventListener("load", () => {
        if (this.checkAuth && this.status === 401 && protectedApi(this.responseURL)
          && this.getResponseHeader("X-Pi-Auth-Required") === "1") requireLogin();
      });
    }
    override open(method: string, url: string | URL, ...args: [] | [async: boolean, username?: string | null, password?: string | null]) {
      this.checkAuth = protectedApi(url);
      Reflect.apply(super.open, this, [method, url, ...args]);
    }
  }

  window.fetch = checkedFetch;
  window.EventSource = CheckedEventSource;
  window.XMLHttpRequest = CheckedXHR;
  return () => {
    active = false;
    probe?.abort();
    if (window.fetch === checkedFetch) window.fetch = fetch;
    if (window.EventSource === CheckedEventSource) window.EventSource = EventSource;
    if (window.XMLHttpRequest === CheckedXHR) window.XMLHttpRequest = XMLHttpRequest;
  };
}
