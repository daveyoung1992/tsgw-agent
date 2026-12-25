import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { validateWebAuthConfig, webAuth, authenticated, OIDC_COOKIE } = await jiti.import("./index.ts");
const { createWebSessionToken } = await jiti.import("../../lib/web-auth.ts");
const { GET, POST, DELETE } = await jiti.import("../../app/api/web-auth/route.ts");
const { GET: start } = await jiti.import("../../app/api/web-auth/oidc/route.ts");
const { GET: finish } = await jiti.import("../../app/api/web-auth/oidc/callback/route.ts");
const { proxy } = await jiti.import("../../proxy.ts");
const origin = "https://localhost:41723";
const issuer = "https://localhost:41234/idp";
const entry = "/api/web-auth/oidc";
const callback = `${entry}/callback`;
const env = {
  PI_WEB_AUTH_MODE: "oidc", PI_WEB_SESSION_SECRET: "s".repeat(40), PI_WEB_PUBLIC_URL: origin,
  PI_WEB_OIDC_ISSUER: issuer, PI_WEB_OIDC_CLIENT_ID: "test-pi", PI_WEB_OIDC_CLIENT_SECRET: "test-client",
  PI_WEB_OIDC_ALLOWED_SUBJECTS: "owner, second", PI_WEB_OIDC_SCOPES: "profile, email openid",
  PI_WEB_OIDC_DISPLAY_NAME: "Example SSO",
};
const password = "test-password";
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
beforeEach(() => {
  process.env = { ...env };
  globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
});
afterEach(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

function request(path, headers = {}, options = {}) {
  return new NextRequest(origin + path, { headers: { host: new URL(origin).host, ...headers }, ...options });
}

function passwordLogin() {
  return POST(request("/api/web-auth", { "content-type": "application/json" }, {
    method: "POST", body: JSON.stringify({ password }),
  }));
}

function cookie(response, name) {
  const value = response.cookies.get(name)?.value;
  assert.ok(value, name);
  return `${name}=${value}`;
}

test("legacy mode alone permits anonymous access, incomplete explicit modes always lock", async () => {
  assert.doesNotThrow(() => validateWebAuthConfig({}));
  assert.equal(authenticated(webAuth({})), true);
  assert.equal(authenticated(webAuth({ PI_WEB_PASSWORD: "" })), true);
  const incomplete = [
    { PI_WEB_AUTH_MODE: "password" }, { PI_WEB_AUTH_MODE: "" }, { PI_WEB_AUTH_MODE: "other" },
    { PI_WEB_AUTH_MODE: "password", PI_WEB_PASSWORD: " " }, { ...env, PI_WEB_AUTH_MODE: "both" },
    { PI_WEB_OIDC_ISSUER: issuer }, { PI_WEB_OIDC_CLIENT_ID: "" },
    { PI_WEB_PUBLIC_URL: origin }, { PI_WEB_SESSION_SECRET: env.PI_WEB_SESSION_SECRET },
    { ...env, PI_WEB_OIDC_SCOPES: '"profile"' },
    { PI_WEB_PASSWORD: password, PI_WEB_OIDC_ALLOWED_SUBJECTS: "owner" },
    { ...env, PI_WEB_PUBLIC_URL: origin + "/other" }, { ...env, PI_WEB_PUBLIC_URL: "http://localhost" },
    { ...env, PI_WEB_OIDC_ISSUER: "https://idp.test/.well-known/openid-configuration" },
    { ...env, PI_WEB_OIDC_ISSUER: "https://user@idp.test/" }, { ...env, PI_WEB_OIDC_ISSUER: "http://idp.test" },
    { ...env, PI_WEB_OIDC_ALLOWED_SUBJECTS: "owner,,other" }, { ...env, PI_WEB_OIDC_ALLOWED_SUBJECTS: "*" },
    { ...env, PI_WEB_SESSION_SECRET: "short" }, { ...env, PI_WEB_OIDC_CLIENT_SECRET: env.PI_WEB_SESSION_SECRET },
  ];
  for (const field of ["SESSION_SECRET", "PUBLIC_URL", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_ALLOWED_SUBJECTS"]) {
    const partial = { ...env, PI_WEB_AUTH_MODE: "both", PI_WEB_PASSWORD: password };
    delete partial[`PI_WEB_${field}`];
    incomplete.push(partial);
  }
  for (const config of incomplete) {
    process.env = config;
    assert.throws(() => validateWebAuthConfig(), /Invalid PI_WEB_AUTH_MODE/);
    assert.equal(proxy(request("/api/sessions")).status, 401);
    assert.equal((await passwordLogin()).status, 404);
    const status = await (await GET(request("/api/web-auth"))).json();
    assert.deepEqual([status.enabled, status.authenticated, status.passwordEnabled, status.oidcEnabled], [true, false, false, false]);
  }
});

test("backchannel port accepts only decimal ports in range and stays private", async () => {
  assert.equal(webAuth().oidc.backchannelPort, undefined);
  for (const port of ["1", "443", "65535"]) {
    process.env.PI_WEB_OIDC_BACKCHANNEL_PORT = port;
    validateWebAuthConfig();
    assert.equal(webAuth().oidc.backchannelPort, Number(port));
    assert.deepEqual(await (await GET(request("/api/web-auth"))).json(), {
      enabled: true, authenticated: false, passwordEnabled: false, oidcEnabled: true, oidcDisplayName: "Example SSO",
    });
  }
  for (const port of ["", "0", "65536", "-1", "+443", "443.0", "1e3", " 443", "443 ", "443/path"]) {
    const config = { ...env, PI_WEB_AUTH_MODE: "both", PI_WEB_PASSWORD: password, PI_WEB_OIDC_BACKCHANNEL_PORT: port };
    assert.throws(() => validateWebAuthConfig(config), /BACKCHANNEL_PORT/);
    assert.equal(webAuth(config).password, undefined);
    assert.equal(webAuth(config).oidc, undefined);
  }
});

test("switching modes preserves both sets of credentials and restores the original login", async () => {
  process.env.PI_WEB_PASSWORD = password;
  const saved = { ...process.env };
  for (const mode of ["password", "oidc", "both", "password", "oidc"]) {
    process.env.PI_WEB_AUTH_MODE = mode;
    validateWebAuthConfig();
    const status = await (await GET(request("/api/web-auth"))).json();
    assert.equal(status.passwordEnabled, mode !== "oidc");
    assert.equal(status.oidcEnabled, mode !== "password");
    const login = await passwordLogin();
    if (mode === "oidc") {
      assert.equal(login.status, 404);
      assert.equal(login.headers.has("set-cookie"), false);
    } else {
      assert.equal(login.status, 200);
      const session = cookie(login, "pi_web_session");
      assert.equal(proxy(request("/api/sessions", { cookie: session })).status, 200);
    }
    if (status.oidcEnabled) {
      assert.equal(webAuth().oidc.clientSecret, saved.PI_WEB_OIDC_CLIENT_SECRET);
      assert.deepEqual(webAuth().oidc.subjects, ["owner", "second"]);
    }
    assert.deepEqual(process.env, { ...saved, PI_WEB_AUTH_MODE: mode });
  }
});

test("password and OIDC sessions are distinct and require an enabled method and valid key", async () => {
  const old = createWebSessionToken(password);
  assert.equal(authenticated(webAuth({ PI_WEB_AUTH_MODE: "password", PI_WEB_PASSWORD: password }), old), true);
  Object.assign(process.env, { PI_WEB_AUTH_MODE: "both", PI_WEB_PASSWORD: password });
  validateWebAuthConfig();
  const login = await passwordLogin();
  const session = cookie(login, "pi_web_session");
  const check = () => proxy(request("/api/sessions", { cookie: session })).status;
  assert.equal(check(), 200);
  assert.equal(authenticated(webAuth(), old), false);
  process.env.PI_WEB_PASSWORD = "changed";
  assert.equal(check(), 401);
  process.env.PI_WEB_PASSWORD = password;
  process.env.PI_WEB_AUTH_MODE = "oidc";
  assert.equal(check(), 401);
  assert.equal(authenticated(webAuth(), old), false);
  assert.equal((await passwordLogin()).status, 404);
  const status = await GET(request("/api/web-auth", { cookie: session }));
  assert.deepEqual(await status.json(), {
    enabled: true, authenticated: false, passwordEnabled: false, oidcEnabled: true, oidcDisplayName: "Example SSO",
  });
  const token = createWebSessionToken(webAuth().oidc.key);
  assert.equal(authenticated(webAuth(), token), true);
  for (const change of [
    { PI_WEB_SESSION_SECRET: "x".repeat(40) }, { PI_WEB_OIDC_ALLOWED_SUBJECTS: "other" },
    { PI_WEB_OIDC_ISSUER: issuer + "/other" }, { PI_WEB_AUTH_MODE: "password" },
  ]) assert.equal(authenticated(webAuth({ ...process.env, ...change }), token), false);
  const logout = await DELETE(request("/api/web-auth"));
  for (const name of [OIDC_COOKIE, "pi_web_session"]) assert.equal(logout.cookies.get(name).maxAge, 0);
});

test("only the exact callback GET permits cross-site document navigation", async () => {
  const headers = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" };
  assert.equal(proxy(request(callback, headers)).status, 200);
  for (const path of [entry, callback + "/nested", callback + "-other", "/api/sessions"]) {
    assert.equal(proxy(request(path, headers)).status, 403);
  }
  for (const req of [request(callback, { ...headers, host: "untrusted.test" }),
    request(callback, { "sec-fetch-site": "cross-site" }), request(callback, { ...headers, "sec-fetch-dest": "iframe" }),
    request(callback, headers, { method: "POST" })]) {
    assert.equal(proxy(req).status, 403);
    assert.equal((await finish(req)).status, 403);
  }
  assert.equal(proxy(request(entry + "/extra")).status, 401);
});

// Exercise openid-client's discovery, token validation and JWKS against an
// in-memory provider. Only the transport is stubbed.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
function jwt(claims, valid) {
  const data = [{ alg: "RS256", kid: "test" }, claims]
    .map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
  const signature = sign("sha256", Buffer.from(data), privateKey);
  if (!valid) signature[0] ^= 1;
  return `${data}.${signature.toString("base64url")}`;
}

async function begin(next, claims = {}, signed = true, { makeRequest = request, metadata = {} } = {}) {
  const exchanges = [];
  const requests = [];
  const backend = new URL(issuer);
  if (process.env.PI_WEB_OIDC_BACKCHANNEL_PORT) backend.port = process.env.PI_WEB_OIDC_BACKCHANNEL_PORT;
  let auth;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), redirect: init.redirect });
    switch (String(url)) {
      case `${backend}/.well-known/openid-configuration`:
        return Response.json({
          issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`, id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"], ...metadata,
        });
      case `${backend}/keys`:
        return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256" }] });
      case `${backend}/token`: {
        exchanges.push(new URLSearchParams(init.body));
        const now = Math.floor(Date.now() / 1000);
        return Response.json({ token_type: "Bearer", access_token: "unused", id_token: jwt({
          iss: issuer, aud: "test-pi", iat: now, exp: now + 90, sub: "second", nonce: auth.get("nonce"), ...claims,
        }, signed) });
      }
      default: throw new Error("Unexpected URL");
    }
  };
  const response = await start(makeRequest(`${entry}?next=${encodeURIComponent(next)}`));
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin + location.pathname, issuer + "/authorize");
  auth = location.searchParams;
  const browser = cookie(response, OIDC_COOKIE);
  const query = new URLSearchParams({ state: auth.get("state"), code: "fixture" });
  function complete(search = query, headers = {}) {
    return finish(request(`${callback}?${search}`, { cookie: browser, ...headers }));
  }
  return { auth, response, complete, exchanges, query, requests };
}

function failed(response) {
  assert.equal(response.headers.get("location"), origin + "/login2?error=oidc");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.cookies.has("pi_web_session"), false);
  assert.equal(response.cookies.get(OIDC_COOKIE).maxAge, 0);
}

test("code + nonce + S256 exchange issues one session, keeps next local and consumes the transaction", async () => {
  const { auth, response, exchanges, complete } = await begin("/debug?session=abc#view");
  assert.equal(auth.get("redirect_uri"), origin + callback);
  assert.equal(auth.get("response_type"), "code");
  assert.equal(auth.get("scope"), "openid profile email");
  assert.equal(auth.get("code_challenge_method"), "S256");
  assert.ok(auth.get("nonce").length >= 32 && auth.get("state").length >= 32);
  assert.notEqual(auth.get("nonce"), auth.get("state"));
  assert.equal(auth.has("client_secret"), false);
  for (const flag of ["httpOnly", "secure"]) assert.equal(response.cookies.get(OIDC_COOKIE)[flag], true);
  const [ok, replay] = await Promise.all([complete(), complete()]);
  failed(replay);
  assert.equal(ok.headers.get("location"), origin + "/debug?session=abc#view");
  assert.equal(ok.headers.get("referrer-policy"), "no-referrer");
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0].get("redirect_uri"), origin + callback);
  assert.equal(exchanges[0].get("client_secret"), env.PI_WEB_OIDC_CLIENT_SECRET);
  assert.equal(createHash("sha256").update(exchanges[0].get("code_verifier")).digest("base64url"), auth.get("code_challenge"));
  const session = cookie(ok, "pi_web_session");
  assert.equal(proxy(request("/api/sessions", { cookie: session })).status, 200);
  assert.equal(ok.cookies.get("pi_web_session").secure, true);
  assert.equal(ok.cookies.get(OIDC_COOKIE).maxAge, 0);
});

test("only discovery, token and JWKS use the alternate port and the public issuer still signs in", async () => {
  process.env.PI_WEB_OIDC_BACKCHANNEL_PORT = "443";
  const { auth, complete, exchanges, requests } = await begin("/debug");
  assert.equal(auth.get("redirect_uri"), origin + callback);
  assert.equal(auth.has("client_secret"), false);
  const ok = await complete();
  assert.equal(ok.headers.get("location"), origin + "/debug");
  assert.equal(exchanges[0].get("redirect_uri"), origin + callback);
  const discovery = ".well-known/openid-configuration";
  assert.deepEqual(requests, [discovery, discovery, "token", "keys"].map(path => ({
    url: `https://localhost/idp/${path}`, redirect: "error",
  })));
  const badSignature = await begin("/", {}, false);
  failed(await badSignature.complete());
  const wrongIssuer = await begin("/", { iss: "https://localhost/idp" });
  failed(await wrongIssuer.complete());
});

test("backchannel rejects foreign endpoints before sending requests, even on the override port", async () => {
  process.env.PI_WEB_OIDC_BACKCHANNEL_PORT = "4443";
  for (const metadata of [
    { token_endpoint: "https://elsewhere.test:41234/token" },
    { token_endpoint: "https://localhost:4443/token" },
    { token_endpoint: "http://localhost:41234/token" },
    { jwks_uri: "https://elsewhere.test:41234/keys" },
  ]) {
    const { complete, requests } = await begin("/", {}, true, { metadata });
    failed(await complete());
    assert.deepEqual(requests.map(r => new URL(r.url).pathname), [
      "/idp/.well-known/openid-configuration", "/idp/.well-known/openid-configuration",
      ...(metadata.jwks_uri ? ["/idp/token"] : []),
    ]);
  }
});

test("backchannel refuses redirects without exposing the token request", async () => {
  process.env.PI_WEB_OIDC_BACKCHANNEL_PORT = "4443";
  const { complete } = await begin("/");
  const provider = globalThis.fetch;
  const redirects = [];
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname !== "/idp/token") return provider(url, init);
    redirects.push(init.redirect);
    return Response.redirect("https://elsewhere.test/", 307);
  };
  failed(await complete());
  assert.deepEqual(redirects, ["error"]);
});

test("ignores unsafe and looping destinations, including callbacks with their own next", async () => {
  for (const next of ["//other.test", "/\\other.test", "/\t/other.test", "https://other.test", "/login2?next=/", entry]) {
    const { query, complete } = await begin(next);
    query.set("next", "//other.test");
    assert.equal((await complete()).headers.get("location"), origin + "/");
  }
});

test("missing or invalid response and browser binding fail before exchange", async t => {
  for (const change of ["state=wrong&code=fixture", "error=denied", "", "duplicate"]) {
    const { query, complete, exchanges } = await begin("/");
    failed(await complete(change === "duplicate" ? query + "&state=dup" : change));
    failed(await complete());
    assert.equal(exchanges.length, 0);
  }
  for (const headers of [{ cookie: "" }, { host: "localhost:49999" }, { "x-forwarded-proto": "http" }]) {
    const { complete, exchanges } = await begin("/");
    failed(await complete(undefined, headers));
    assert.equal(exchanges.length, 0);
  }
  const { complete, exchanges } = await begin("/");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(301_000);
  failed(await complete());
  assert.equal(exchanges.length, 0);
});

test("TLS termination preserves the configured origin and port during login and exchange", async () => {
  const external = "https://127.0.0.1:49329";
  const headers = { host: "127.0.0.1:49329", "x-forwarded-proto": "https", "x-forwarded-host": "other.test" };
  process.env.PI_WEB_PUBLIC_URL = external;
  const viaProxy = (path, extra) => new NextRequest("http://localhost:31000" + path, { headers: { ...headers, ...extra } });
  assert.equal(proxy(viaProxy("/")).headers.get("location"), external + "/login2");
  const { auth, response, query, exchanges } = await begin("/debug", {}, true, { makeRequest: viaProxy });
  assert.equal(auth.get("redirect_uri"), external + callback);
  const returned = viaProxy(`${callback}?${query}`, {
    cookie: cookie(response, OIDC_COOKIE), "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
  });
  assert.equal(proxy(returned).status, 200);
  const ok = await finish(returned);
  assert.equal(ok.headers.get("location"), external + "/debug");
  assert.equal(ok.cookies.get("pi_web_session").secure, true);
  assert.equal(exchanges[0].get("redirect_uri"), external + callback);
});

test("issuer, audience, signature, expiration, nonce and exact subject are required", async () => {
  for (const claims of [{ iss: issuer + "/wrong" }, { aud: "another" }, { nonce: "wrong" }, { exp: 1 }, { sub: "Owner" }, { sub: "stranger" }, null]) {
    const { complete, exchanges } = await begin("/", claims ?? {}, claims !== null);
    failed(await complete());
    assert.equal(exchanges.length, 1);
  }
});
