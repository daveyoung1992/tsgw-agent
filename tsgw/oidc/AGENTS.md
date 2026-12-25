# Web authentication and OIDC

## Boundary

[Configuration and HTTP contract](README.md) is the operator reference. This module authenticates access to one Pi Web instance. It does not authorize individual tools, assign roles, store IdP tokens, manage the provider session or change the model-provider flows under `app/api/auth/`.

- Node-only `@/tsgw/oidc` exposes synchronous `validateWebAuthConfig()`, `webAuth()`, `authenticated()`, OIDC paths, navigation and cookie helpers. Call validation at startup. The request path must still fail closed independently. Keep the parsed configuration server-side. Return only the public status fields.
- `@/tsgw/oidc/server` exports `startOidc()` and `finishOidc()` to the two route handlers. Keep discovery and token exchange out of the proxy and startup. Use `openid-client` v6 to validate state, nonce, token claims and the JWKS signature. Keep the independent browser binding, bounded single-use transaction store and PKCE S256. Never log authorization URLs, callbacks, responses or exceptions containing secrets.
- `oidc.test.mjs` runs the real proxy, handlers and library with an in-memory provider and ephemeral signing key. Isolate the test environment from installed service credentials.

## Module-external integration inventory

| Files and entry points | Purpose and upgrade checks |
| --- | --- |
| `lib/web-auth.ts` password comparison, `WebSessionKey`, `createWebSessionToken()`, `isValidWebSessionToken()`, `webSessionCookie()` | Shared cryptographic and cookie primitives. Preserve v1 verification only where enabled, method-bound v2 signatures, expiry, constant-time comparison and Secure behind TLS termination. The Basic parser and fixed username were removed. |
| `proxy.ts` `proxy()` and `routeRequest()` | Preserve framing, CORS, Host and origin controls. Exempt the two exact GET routes from session checks. Only the callback can accept a cross-site document return. Keep the challenge-free API 401 marker and page return path. |
| `app/api/web-auth/route.ts` `GET`, `POST`, `DELETE` and `route.test.mjs` | Expose login capabilities, preserve the source IP header, verify only enabled methods, sign a session and clear cookies. Keep the password comparison and throttle update synchronous after body parsing. |
| `app/api/web-auth/oidc/route.ts` and `app/api/web-auth/oidc/callback/route.ts` `GET` | Thin dynamic Next route registration. Match the registered redirect exactly, including the public port. |
| `package.json` `devDependencies`, `files` and `package-lock.json` | Next bundles `openid-client` into server chunks during the build. The installed package must work with no separately installed OIDC libraries. The bundled library provides OIDC code flow, PKCE and JWT validation. Ship the configuration guide. Keep the module test glob and release identity. |
| `instrumentation-node.ts` `registerNodeInstrumentation()` | Run `validateWebAuthConfig()` before serving requests. Coordinate the independent private health socket with [health](../health/index.ts). No HTTP health bypass. |
| `bin/pi-web.js` `startServer()` and `bin/pi-web-options.js` `getHelpText()` | Mode-aware startup warning and CLI help. Do not advertise Basic access. |
| `lib/web-auth.test.mjs`, `lib/web-auth-proxy.test.mjs` | Cover password primitives, legacy cookies, proxy redirects, ignored Authorization headers and the 401 contract. |
| `README.md`, `docs/README.zh-CN.md`, `docs/README.ja.md`, `docs/README.ru.md` | User-facing login and API guidance across supported documentation languages. |
| `compose.yaml` service environment and `docs/docker.md` configuration | Forward the selected mode, password and OIDC variables, including optional `PI_WEB_OIDC_BACKCHANNEL_PORT` in Compose. Compose defaults to explicit password mode. |
| `tsgw/AGENTS.md` and `docs/agents/files-and-access.md` | Module index, login guide link, password-only throttle and API authentication notes. |
| `tsgw/release/oidc-e2e.mjs` | Separate release-side browser fixture with distinct HTTPS ports for browser authorization and discovery/token/JWKS, signed callbacks, rejection and health checks. Keep local simulated identities and isolated build artifacts. |

## Host contracts

- Retain `lib/request-security.ts` Host, origin and JSON guards, `lib/login-destination.ts` same-origin resolution, `lib/auth-throttle.ts` global password backoff, and `lib/frame-ancestors.ts` page protections. An allowed origin alone must never authenticate a request.
- Keep the [login UI](../login2/AGENTS.md), [CORS](../cors/AGENTS.md), [private environment filtering](../secret-env/index.ts) and health socket in their owning modules. Ensure project commands, terminal and MCP configuration cannot inherit the client secret or session secret. Login clients use a top-level navigation and cookie authentication.
- On `openid-client` upgrades verify that discovery propagates `customFetch` to token and JWKS requests. With the port override, check HTTPS and the original issuer origin before rewriting the port and reject redirects. Preserve the external issuer, TLS hostname and non-repudiation checks.
- After Next upgrades verify that both route handlers see the same process-global transaction store, `Host` and scheme survive TLS termination, and multiple `Set-Cookie` headers survive the callback. The in-memory store requires a single process or sticky routing.

## Verification

Run from the project root with service credentials removed from the test environment.

```sh
node --experimental-strip-types --test tsgw/oidc/*.test.mjs app/api/web-auth/*.test.mjs lib/web-auth*.test.mjs lib/auth-throttle.test.mjs lib/login-destination.test.mjs lib/request-security.test.mjs lib/frame-ancestors.test.mjs tsgw/cors/*.test.mjs
node_modules/.bin/eslint lib/web-auth.ts proxy.ts app/api/web-auth tsgw/oidc
node_modules/.bin/tsc --noEmit --incremental false
```

Check malformed and missing modes, partial OIDC configuration, cookie migration, method separation, untrusted hosts, cross-site fetches, unsafe return paths, replay, expiry, wrong issuer, audience, nonce, subject and invalid signatures. Unit tests do not cover a real reverse proxy, browser cookie enforcement or process layout. Run the release browser fixture separately against an isolated production build. Never run `next build` in the development tree.
