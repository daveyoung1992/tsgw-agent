# Pi Web authentication

Pi Web has one shared workspace. Each person who signs in gets the operator's access to files, terminals and agents. Restrict the identity provider (IdP) client and list only trusted operator subjects. OIDC does not create separate workspaces or roles.

## Choose a login mode

| `PI_WEB_AUTH_MODE` | Local password | OIDC | Requirements |
| --- | --- | --- | --- |
| Unset | Enabled when `PI_WEB_PASSWORD` is nonempty | Off | An existing installation with no password and no new authentication settings remains open. Use only on a trusted local listener. |
| `password` | On | Off | Set `PI_WEB_PASSWORD`. An independent `PI_WEB_SESSION_SECRET` is optional. |
| `both` | On | On | Set the password and all required OIDC settings. Either method can sign in. |
| `oidc` | Off | On | Set all required OIDC settings. Keep any saved `PI_WEB_PASSWORD`. Password login and password sessions are disabled. |

Once both methods are configured, change only `PI_WEB_AUTH_MODE` and restart the service. Keep the password, OIDC credentials, allowed subjects and session secret in the protected configuration across switches. Re-enabling a method allows the original credentials to work again. A still-valid cookie for that method can also become usable again.

Set the mode explicitly when configuring OIDC. A missing mode with **any** `PI_WEB_OIDC_*` variable, an empty or unknown mode, or an incomplete selected mode fails startup. The server also refuses anonymous access if only the public URL or session secret is set. An invalid `both` configuration disables both methods. The startup check is local. Provider reachability and credentials are checked during sign-in.

## Configure OIDC

1. Register a **confidential web client** with authorization code flow, PKCE S256, `client_secret_post`, query response mode and signed ID tokens. Enable discovery and publish the signing keys via HTTPS JWKS. Use an issuer URL that exactly matches `issuer` in discovery and `iss` in the ID token, including any trailing slash.
2. Set the one exact redirect URI to `https://pi.example.org/api/web-auth/oidc/callback`, replacing the origin with your public origin. Include any nondefault port. Leave off a trailing slash, query, fragment and wildcard. A local HTTPS origin such as `https://localhost:41723` works with a trusted test CA. The browser and Node must trust the respective TLS certificates.
3. Configure the service environment. Supply the two secrets through your secret manager, keep them out of source control and redact authentication queries from proxy logs. An example of the nonsecret settings follows.

```sh
PI_WEB_AUTH_MODE=oidc
PI_WEB_PUBLIC_URL=https://pi.example.org
PI_WEB_ALLOWED_HOSTS=pi.example.org
PI_WEB_OIDC_ISSUER=https://id.example.org/tenant
PI_WEB_OIDC_CLIENT_ID=pi-web
PI_WEB_OIDC_ALLOWED_SUBJECTS=operator-id-1,operator-id-2
PI_WEB_OIDC_SCOPES='openid profile'
PI_WEB_OIDC_DISPLAY_NAME='Company SSO'
```

| Variable | Contract |
| --- | --- |
| `PI_WEB_SESSION_SECRET` | Required for `both` and `oidc`. Use an independent, stable, randomly generated secret of at least 32 bytes. The server rejects values shorter than 32 UTF-8 bytes after trimming or equal to the password or active OIDC client secret. |
| `PI_WEB_PUBLIC_URL` | Required HTTPS origin. An optional final `/` is accepted. No path prefix, user info, query or fragment. |
| `PI_WEB_OIDC_ISSUER` | Required HTTPS issuer. A tenant path is allowed. Supply the issuer itself and leave discovery to the client. |
| `PI_WEB_OIDC_BACKCHANNEL_PORT` | Optional decimal port from `1` to `65535` for server-side discovery, token exchange and JWKS retrieval. Omit it to use the provider's advertised ports. An empty or invalid value fails startup in `oidc` and `both` modes. |
| `PI_WEB_OIDC_CLIENT_ID`, `PI_WEB_OIDC_CLIENT_SECRET` | Required credentials of the registered confidential client. |
| `PI_WEB_OIDC_ALLOWED_SUBJECTS` | Required comma-separated exact, case-sensitive ID token `sub` values. Surrounding whitespace is trimmed. Empty entries and `*` are rejected. Email, groups and display names grant no access. |
| `PI_WEB_OIDC_SCOPES` | Optional whitespace- or comma-separated scope tokens. Defaults to `openid`, which is always included once. |
| `PI_WEB_OIDC_DISPLAY_NAME` | Optional login button label, default `OIDC`. |

Use `PI_WEB_OIDC_BACKCHANNEL_PORT` when Pi Web reaches the same trusted IdP on a different HTTPS port. For example, with issuer `https://id.example.org/tenant` and port `8443`, Node connects to `https://id.example.org:8443` and verifies the certificate for `id.example.org`. Discovery, token and JWKS URLs must match the original issuer's scheme, hostname and effective port before substitution. The server rejects redirects and other origins. Keep the public issuer in discovery and signed ID tokens. The browser uses the advertised authorization URL and the registered callback. The usual issuer, audience, nonce and signature checks still apply.

At the TLS terminator, preserve the external `Host` including port and overwrite `X-Forwarded-Proto` with `https`. Block direct access to the backend. Configure the external hostname through the existing `PI_WEB_ALLOWED_HOSTS` or `PI_WEB_HOSTNAME` guard. Adding the IdP to CORS is unnecessary. Route the authorization start and return to the same Node process.

## API and session behavior

- `GET /api/web-auth` returns `enabled`, `authenticated`, `passwordEnabled`, `oidcEnabled` (booleans) and `oidcDisplayName` (string). It retains `X-Pi-Source-IP` and `Cache-Control: no-store`. An open installation returns `enabled=false` and `authenticated=true`. The response contains no provider credentials or tokens.
- `POST /api/web-auth` accepts a JSON body with `password` only when password login is enabled. Store the returned `pi_web_session` cookie for subsequent requests. Disabled password login returns 404. A failed password returns 401 and a retry delay, with further attempts blocked by 429 until that delay elapses.
- Navigate the browser to `GET /api/web-auth/oidc?next=%2Fdebug` to start OIDC. Only a local `/`-prefixed destination on the configured origin is accepted. Unsafe targets and login loops fall back to `/`. The callback ignores its own `next` parameter.
- `GET /api/web-auth/oidc/callback` consumes the pending transaction once. OIDC failures redirect to `/login2?error=oidc` with no provider error details. Untrusted requests can be rejected earlier with 403. Only this exact callback permits a cross-site document return.
- Protected APIs require the session cookie. Missing or expired sessions return 401 with `X-Pi-Auth-Required: 1`, no `WWW-Authenticate` challenge and no caching. HTTP Basic authentication has been removed. Use the private health socket for managed checks.
- `DELETE /api/web-auth` clears the local session and pending browser cookie. The IdP session remains active. A subsequent login may complete without an IdP prompt.

The browser receives a temporary Secure, HttpOnly, SameSite=Lax cookie containing an opaque identifier. The server keeps state, nonce, verifier and destination for five minutes, with at most 256 pending logins per process. Starting again replaces the browser's previous transaction. Restarting the process cancels pending logins. Provider access and refresh tokens are discarded.

The signed `pi_web_session` lasts 30 days. It is HttpOnly, SameSite=Lax, path `/` and Secure over HTTPS. Password-only installs without a separate secret keep their v1 password sessions. An independent secret uses v2 signatures specific to the sign-in method. Rotating the secret invalidates all v2 sessions. Changing the password invalidates password sessions. Changing the issuer, client ID, public origin or subject list invalidates OIDC sessions. IdP-side revocation alone does not end an existing local session. To revoke access immediately, update the subject list or rotate the session secret and restart with the new configuration.

See [module integration and verification](AGENTS.md) and [login page behavior](../login2/README.md).
