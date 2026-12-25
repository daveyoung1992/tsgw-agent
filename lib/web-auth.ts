import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PI_WEB_SESSION_COOKIE = "pi_web_session";
export const PI_WEB_SESSION_MAX_AGE = 60 * 60 * 24 * 30;

function hashSecret(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function secretsEqual(actual: string, expected: string): boolean {
  return timingSafeEqual(hashSecret(actual), hashSecret(expected));
}

export function isWebPasswordEnabled(
  password?: string,
): password is string {
  const value = arguments.length ? password : process.env.PI_WEB_PASSWORD;
  return typeof value === "string" && value.length > 0;
}

export function isValidWebPassword(
  suppliedPassword: string,
  password: string | undefined,
): boolean {
  return isWebPasswordEnabled(password) && secretsEqual(suppliedPassword, password);
}

// A string is the original password-only installation's v1 signing key.
export type WebSessionKey = string | { method: "password" | "oidc"; secret: string };

function sessionVersion(key: WebSessionKey): string {
  return typeof key === "string" ? "v1" : `v2.${key.method}`;
}

function sessionSignature(payload: string, key: WebSessionKey): string {
  const secret = typeof key === "string" ? key : key.secret;
  return createHmac("sha256", secret).update(`pi-web-session:${payload}`, "utf8").digest("hex");
}

export function createWebSessionToken(
  key: WebSessionKey,
  now = Date.now(),
  nonce = randomBytes(16).toString("hex"),
): string {
  const payload = `${sessionVersion(key)}.${Math.floor(now / 1000) + PI_WEB_SESSION_MAX_AGE}.${nonce}`;
  return `${payload}.${sessionSignature(payload, key)}`;
}

export function isValidWebSessionToken(
  token: string | undefined,
  key: WebSessionKey | undefined,
  now = Date.now(),
): boolean {
  if (!token || !key) return false;
  const match = /^((v1|v2\.(?:password|oidc))\.(\d+)\.[a-f0-9]{32})\.([a-f0-9]{64})$/.exec(token);
  if (!match || match[2] !== sessionVersion(key)) return false;
  const expiresAt = Number(match[3]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(now / 1000)) return false;
  return secretsEqual(match[4], sessionSignature(match[1], key));
}

export function webSessionCookie(request: Request, key?: WebSessionKey) {
  return {
    name: PI_WEB_SESSION_COOKIE,
    value: key ? createWebSessionToken(key) : "",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: new URL(request.url).protocol === "https:"
      || request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim() === "https",
    path: "/",
    maxAge: key ? PI_WEB_SESSION_MAX_AGE : 0,
  };
}
