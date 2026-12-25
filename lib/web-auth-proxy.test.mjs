import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const originalPassword = process.env.PI_WEB_PASSWORD;
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { proxy } = await jiti.import("../proxy.ts");
const { createWebSessionToken } = await jiti.import("./web-auth.ts");
const { getAuthRetryAfterMs, recordAuthFailure, recordAuthSuccess } = await import("./auth-throttle.ts");

before(() => { process.env.PI_WEB_PASSWORD = "secret"; });
beforeEach(() => { recordAuthSuccess(); });
after(() => {
  recordAuthSuccess();
  if (originalPassword === undefined) delete process.env.PI_WEB_PASSWORD;
  else process.env.PI_WEB_PASSWORD = originalPassword;
});

function request(path, headers = {}) {
  return new NextRequest(`http://localhost${path}`, {
    headers: { Host: "localhost", ...headers },
  });
}

test("redirects page navigation to login2 and preserves its query", () => {
  const response = proxy(request("/?session=abc"));
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "http://localhost/login2?next=%2F%3Fsession%3Dabc");
});

test("redirects a plain root navigation to login2 without adding next", () => {
  const response = proxy(request("/"));
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "http://localhost/login2");
});

test("does not require login when the web password is disabled", () => {
  delete process.env.PI_WEB_PASSWORD;
  try {
    const response = proxy(request("/?session=abc"));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-middleware-next"), "1");
  } finally {
    process.env.PI_WEB_PASSWORD = "secret";
  }
});

test("accepts a signed session for pages", () => {
  const token = createWebSessionToken("secret");
  const response = proxy(request("/", { Cookie: `pi_web_session=${token}` }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-middleware-next"), "1");
});

test("rejects Basic Auth on pages and APIs", () => {
  const authorization = `Basic ${Buffer.from("pi:secret").toString("base64")}`;
  const api = proxy(request("/api/sessions", { Authorization: authorization }));
  assert.equal(api.status, 401);
  assert.equal(api.headers.get("x-pi-auth-required"), "1");
  assert.equal(api.headers.has("www-authenticate"), false);
  assert.equal(proxy(request("/", { Authorization: authorization })).status, 307);
  assert.equal(proxy(request("/api/sessions")).status, 401);
});

test("leaves the login endpoint reachable without a session", () => {
  assert.equal(proxy(request("/login")).status, 200);
  assert.equal(proxy(request("/api/web-auth")).status, 200);
});

function basic(password) {
  return `Basic ${Buffer.from(`pi:${password}`).toString("base64")}`;
}

test("ignored authorization headers neither authenticate nor consume the form throttle", async () => {
  const { GET } = await jiti.import("../app/api/web-auth/route.ts");
  for (const Authorization of [basic("guess"), basic("secret"), "Bearer token"]) {
    const response = proxy(request("/api/sessions", { Authorization }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("www-authenticate"), false);
    const status = await GET(request("/api/web-auth", { Authorization }));
    assert.equal((await status.json()).authenticated, false);
    assert.equal(getAuthRetryAfterMs(), 0);
  }
});

test("a signed session keeps working while password attempts are blocked", () => {
  recordAuthFailure();
  const token = createWebSessionToken("secret");
  const response = proxy(request("/api/sessions", {
    Authorization: basic("guess"),
    Cookie: `pi_web_session=${token}`,
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-middleware-next"), "1");
});
