import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { installAuthRecovery } = await jiti.import("./auth-recovery.ts");
const { safeLoginDestination, oidcLoginHref } = await jiti.import("./login-navigation.ts");
const origin = "https://pi.example";
const page = "/debug?session=abc%26d#events";
const login = `/login2?${new URLSearchParams({ next: page })}`;
const expired = { enabled: true, authenticated: false, passwordEnabled: false, oidcEnabled: true, oidcDisplayName: "SSO" };
const marked = { "X-Pi-Auth-Required": "1" };

test("login destinations survive both handoffs without creating external links or login loops", () => {
  for (const bad of [null, "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example",
    "/a/..//evil.example", "/login", "/login2/?next=/", "/foo/../login", "/api/web-auth/oidc?next=/"]) {
    assert.equal(safeLoginDestination(bad, origin), "/", bad);
  }
  const url = new URL(oidcLoginHref(safeLoginDestination(page, origin)), origin);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/api/web-auth/oidc");
  assert.deepEqual([...url.searchParams], [["next", page]]);
});

function fixture(t) {
  const redirects = [];
  const replies = [];
  const calls = [];
  const location = Object.assign(new URL(page, origin), { replace: url => redirects.push(url) });
  const browser = {
    location,
    async fetch(...args) {
      calls.push(args);
      const response = replies.shift();
      if (response instanceof Error) throw response;
      return response;
    },
    EventSource: class extends EventTarget {
      constructor(url) { super(); this.url = new URL(url, location).href; }
    },
    XMLHttpRequest: class extends EventTarget {
      open(method, url) { this.responseURL = new URL(url, location).href; }
      getResponseHeader(key) { return this.headers.get(key); }
    },
  };
  const originals = { ...browser };
  globalThis.window = browser;
  globalThis.document = { baseURI: location.href };
  t.mock.method(globalThis, "fetch", (...args) => browser.fetch(...args));
  const dispose = installAuthRecovery();
  t.after(() => {
    dispose();
    delete globalThis.window;
    delete globalThis.document;
    assert.equal(browser.fetch, originals.fetch);
    assert.equal(browser.EventSource, originals.EventSource);
    assert.equal(browser.XMLHttpRequest, originals.XMLHttpRequest);
  });
  return { browser, redirects, calls, replies, dispose };
}

function denied(url, status = 401, headers = marked) {
  const response = new Response("denied", { status, headers });
  Object.defineProperty(response, "url", { value: new URL(url, origin).href });
  return response;
}

test("fetch checks request and response origin, API boundary, marker and current page", async t => {
  const { replies, redirects, browser } = fixture(t);
  const path = "/api/models";
  const outside = "https://elsewhere.example/api/models";
  for (const [input, response] of [
    [path, denied(path, 401, {})], [path, denied(path, 403)], [path, denied(path, 401, { "X-Pi-Auth-Required": "0" })],
    [outside, denied(outside)], [path, denied(outside)], [outside, denied(path)], ["/apiary", denied(path)],
    ["/api/web-auth", denied(path)], [path, denied("/api/web-auth/oidc")],
  ]) {
    replies.push(response);
    assert.equal(await browser.fetch(input), response);
    assert.equal(await response.text(), "denied");
  }
  replies.push(new TypeError("offline"));
  await assert.rejects(browser.fetch(path), /offline/);
  for (const loginPath of ["/login", "/login2/"]) {
    browser.location.pathname = loginPath;
    replies.push(denied(path));
    await browser.fetch(path);
  }
  assert.deepEqual(redirects, []);
  browser.location.pathname = "/debug";
  replies.push(denied(path), denied(path), denied(path));
  await Promise.all([new Request(origin + path), new URL(path, origin), path].map(input => browser.fetch(input)));
  assert.deepEqual(redirects, [login]);
});

test("upload progress requests recover only for marked local API errors", t => {
  const { browser, redirects } = fixture(t);
  const xhr = new browser.XMLHttpRequest();
  xhr.status = 401;
  xhr.headers = new Headers(marked);
  xhr.open("GET", "https://elsewhere.example/api/files");
  xhr.dispatchEvent(new Event("load"));
  xhr.open("POST", "/api/files/path?type=upload");
  xhr.headers = new Headers();
  xhr.dispatchEvent(new Event("load"));
  assert.deepEqual(redirects, []);
  xhr.headers = new Headers(marked);
  xhr.dispatchEvent(new Event("load"));
  assert.deepEqual(redirects, [login]);
});

test("SSE errors share an uncached session check and tolerate outages, invalid sessions JSON and app error messages", async t => {
  const { browser, redirects, replies, calls } = fixture(t);
  const stream = new browser.EventSource("/api/agent/a/events");
  const terminal = new browser.EventSource("/api/terminal/b/events");
  const fail = source => source.dispatchEvent(new Event("error"));
  fail(new browser.EventSource("https://elsewhere.example/api/agent/a/events"));
  fail(new browser.EventSource("/api/web-auth"));
  stream.dispatchEvent(new MessageEvent("error", { data: "application error" }));
  assert.equal(calls.length, 0);
  for (const response of [new Error("offline"), denied("/api/web-auth"), Response.json(expired, { status: 503 }),
    new Response("bad JSON"), Response.json({}), Response.json({ ...expired, authenticated: true }),
    Response.json({ ...expired, enabled: false }), Response.json(expired)]) {
    assert.deepEqual(redirects, []);
    const count = calls.length;
    replies.push(response);
    fail(stream);
    fail(terminal);
    await setImmediate();
    assert.equal(calls.length, count + 1);
    assert.equal(calls[count][0], "/api/web-auth");
    assert.equal(calls[count][1].cache, "no-store");
    assert.equal(calls[count][1].redirect, "error");
  }
  assert.deepEqual(redirects, [login]);
});

test("a late SSE probe cannot race a marked fetch or a layout cleanup", async t => {
  const { browser, replies, redirects, dispose } = fixture(t);
  const stream = new browser.EventSource("/api/agent/a/events");
  let resolve;
  replies.push(new Promise(done => { resolve = done; }), denied("/api/other"));
  stream.dispatchEvent(new Event("error"));
  await browser.fetch("/api/other");
  assert.deepEqual(redirects, [login]);
  dispose();
  resolve(Response.json(expired));
  await setImmediate();
  assert.deepEqual(redirects, [login]);
});
