import { createHmac } from "node:crypto";
import { isValidWebSessionToken, type WebSessionKey } from "@/lib/web-auth";
import { isApiRequestHostAllowed } from "@/lib/request-security";

export const OIDC_START = "/api/web-auth/oidc";
export const OIDC_CALLBACK = `${OIDC_START}/callback`;
export const OIDC_COOKIE = "__Host-pi_web_oidc";

export interface OidcSettings {
  origin: string;
  issuer: string;
  backchannelPort?: number;
  clientId: string;
  clientSecret: string;
  scope: string;
  subjects: string[];
  key: { method: "oidc"; secret: string };
}

interface WebAuth {
  enabled: boolean;
  password?: { value: string; key: WebSessionKey };
  oidc?: OidcSettings;
  oidcDisplayName: string;
}

function httpsUrl(value: string | undefined): URL | undefined {
  if (!value || !/^https:\/\/[^/]/.test(value) || /[\s\\?#]/.test(value)) return;
  const url = URL.parse(value);
  if (url && !url.username && !url.password) return url;
}

function oidcSettings(env: NodeJS.ProcessEnv, secret: string): OidcSettings | undefined {
  const publicUrl = httpsUrl(env.PI_WEB_PUBLIC_URL);
  if (!publicUrl || !/^https:\/\/[^/]+\/?$/.test(env.PI_WEB_PUBLIC_URL ?? "")) return;
  const issuer = env.PI_WEB_OIDC_ISSUER;
  const port = env.PI_WEB_OIDC_BACKCHANNEL_PORT;
  let backchannelPort: number | undefined;
  if (port !== undefined) {
    backchannelPort = Number(port);
    if (!/^[0-9]+$/.test(port) || backchannelPort < 1 || backchannelPort > 65535) return;
  }
  const clientId = env.PI_WEB_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.PI_WEB_OIDC_CLIENT_SECRET;
  const subjects = env.PI_WEB_OIDC_ALLOWED_SUBJECTS?.split(",").map(value => value.trim());
  if (!issuer || !httpsUrl(issuer)
    || issuer.includes("/.well-known/") || !clientId || !clientSecret?.trim() || clientSecret === secret
    || !subjects?.length || subjects.some(value => !value || value === "*")) return;

  const { origin } = publicUrl;
  const scopes = (env.PI_WEB_OIDC_SCOPES ?? "").split(/[\s,]+/).filter(Boolean);
  // RFC 6749 scope-token excludes spaces, double quotes and backslashes.
  if (scopes.some(value => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value))) return;
  const scope = [...new Set(["openid", ...scopes])].join(" ");
  // Changing the trust boundary also revokes existing sessions and pending logins.
  const signingKey = createHmac("sha256", secret)
    .update(JSON.stringify(["oidc", origin, issuer, clientId, subjects])).digest("hex");
  return { origin, issuer, backchannelPort, clientId, clientSecret, scope, subjects, key: { method: "oidc", secret: signingKey } };
}

/** Only an unconfigured legacy installation may serve requests anonymously. */
export function webAuth(env: NodeJS.ProcessEnv = process.env): WebAuth {
  const mode = env.PI_WEB_AUTH_MODE;
  const password = env.PI_WEB_PASSWORD;
  const secret = env.PI_WEB_SESSION_SECRET;
  const locked: WebAuth = { enabled: true, oidcDisplayName: env.PI_WEB_OIDC_DISPLAY_NAME?.trim() || "OIDC" };
  if (mode === undefined) {
    if (Object.keys(env).some(name => name.startsWith("PI_WEB_OIDC_"))) return locked;
    if (!password) {
      if (secret !== undefined || env.PI_WEB_PUBLIC_URL !== undefined) return locked;
      return { ...locked, enabled: false };
    }
  }
  if (mode !== undefined && mode !== "password" && mode !== "both" && mode !== "oidc") return locked;
  if (secret !== undefined && (Buffer.byteLength(secret.trim()) < 32 || secret === password)) return locked;

  const auth = { ...locked };
  if (mode !== "oidc") {
    if (!password || (mode !== undefined && !password.trim())) return locked;
    auth.password = {
      value: password,
      key: secret ? {
        method: "password",
        secret: createHmac("sha256", secret).update(`password:${password}`).digest("hex"),
      } : password,
    };
  }
  if (mode === "both" || mode === "oidc") {
    if (!secret) return locked;
    auth.oidc = oidcSettings(env, secret);
    if (!auth.oidc) return locked;
  }
  return auth;
}

export function authenticated(auth: WebAuth, token?: string): boolean {
  return !auth.enabled
    || (!!auth.password && isValidWebSessionToken(token, auth.password.key))
    || (!!auth.oidc && isValidWebSessionToken(token, auth.oidc.key));
}

/** Synchronous startup check. Discovery is deferred to a real login. */
export function validateWebAuthConfig(env: NodeJS.ProcessEnv = process.env): void {
  const auth = webAuth(env);
  if (auth.enabled && !auth.password && !auth.oidc) {
    throw new Error("Invalid PI_WEB_AUTH_MODE or incomplete web login configuration. Check PI_WEB_PASSWORD, PI_WEB_SESSION_SECRET (independent, 32+ bytes), PI_WEB_PUBLIC_URL and PI_WEB_OIDC_ISSUER, CLIENT_ID, CLIENT_SECRET, ALLOWED_SUBJECTS and optional PI_WEB_OIDC_BACKCHANNEL_PORT (1-65535).");
  }
}

/** A cross-site IdP return is a top-level navigation. Older clients may omit Fetch Metadata. */
export function isOidcNavigation(request: Request, path: string): boolean {
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  const legacy = mode === null && dest === null && request.headers.get("sec-fetch-site") !== "cross-site";
  return request.method === "GET" && new URL(request.url).pathname === path
    && (legacy || (mode === "navigate" && dest === "document"))
    && isApiRequestHostAllowed(request);
}

export function oidcCookie(value = "", maxAge = 0) {
  return { name: OIDC_COOKIE, value, maxAge, httpOnly: true, secure: true, sameSite: "lax" as const, path: "/" };
}
