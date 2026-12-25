import { NextResponse, type NextRequest } from "next/server";
import * as client from "openid-client";
import { safeLoginDestination } from "@/lib/login-destination";
import { isApiRequestAllowed } from "@/lib/request-security";
import { webSessionCookie } from "@/lib/web-auth";
import {
  isOidcNavigation, OIDC_CALLBACK, OIDC_COOKIE, OIDC_START, oidcCookie, webAuth, type OidcSettings,
} from "./index";

const lifetime = 300;
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

interface PendingLogin {
  expires: number;
  binding: string;
  state: string;
  nonce: string;
  verifier: string;
  destination: URL;
}

// The two routes can be bundled separately. Keep only an opaque, independent
// browser identifier in the cookie. A process restart invalidates pending codes.
const store = globalThis as typeof globalThis & { piWebOidcLogins?: Map<string, PendingLogin> };
const pending = store.piWebOidcLogins ??= new Map<string, PendingLogin>();

function redirect(url: URL) {
  return NextResponse.redirect(url, { status: 303, headers });
}

function failed(request: Request, settings?: OidcSettings) {
  const response = redirect(new URL("/login2?error=oidc", settings?.origin ?? request.url));
  response.cookies.set(oidcCookie());
  return response;
}

function onPublicOrigin(request: Request, settings: OidcSettings): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",", 1)[0].trim()
    ?? new URL(request.url).protocol.slice(0, -1);
  const host = request.headers.get("host");
  return proto === "https" && !!host && URL.parse(`https://${host}`)?.origin === settings.origin;
}

async function discover(settings: OidcSettings) {
  const issuer = new URL(settings.issuer);
  const options: client.DiscoveryRequestOptions = { timeout: 10, execute: [client.enableNonRepudiationChecks] };
  if (settings.backchannelPort !== undefined) {
    const port = String(settings.backchannelPort);
    options[client.customFetch] = async (input, init) => {
      const url = new URL(input);
      // Check the advertised origin before replacing its port, including for JWKS.
      if (url.protocol !== "https:" || url.origin !== issuer.origin || url.username || url.password) {
        throw new Error("Unexpected OIDC backchannel origin");
      }
      url.port = port;
      return fetch(url, { ...init, redirect: "error" } as RequestInit);
    };
  }
  const config = await client.discovery(issuer, settings.clientId, settings.clientSecret, undefined, options);
  if (config.serverMetadata().issuer !== settings.issuer) throw new Error("Unexpected OIDC issuer");
  return config;
}

function destination(next: string | null, origin: string): URL {
  const url = new URL(safeLoginDestination(next, origin), origin);
  if (url.username || url.password || /^\/(?:login2?|api\/web-auth)(?:\/|$)/.test(url.pathname)) {
    return new URL("/", origin);
  }
  return url;
}

export async function startOidc(request: NextRequest) {
  if (!isOidcNavigation(request, OIDC_START) || !isApiRequestAllowed(request)) {
    return new NextResponse(null, { status: 403, headers });
  }
  const { oidc } = webAuth();
  if (!oidc || !onPublicOrigin(request, oidc)) return failed(request, oidc);
  try {
    const config = await discover(oidc);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const verifier = client.randomPKCECodeVerifier();
    const authorization = client.buildAuthorizationUrl(config, {
      redirect_uri: oidc.origin + OIDC_CALLBACK,
      response_type: "code",
      scope: oidc.scope,
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    const browser = client.randomState();
    const response = redirect(authorization);
    response.cookies.set(oidcCookie(browser, lifetime));
    const now = Date.now();
    for (const [id, login] of pending) {
      if (login.expires <= now) pending.delete(id);
    }
    const previous = request.cookies.get(OIDC_COOKIE)?.value;
    if (previous) pending.delete(previous);
    if (pending.size >= 256) return failed(request, oidc);
    pending.set(browser, {
      expires: now + lifetime * 1000, binding: oidc.key.secret, state, nonce, verifier,
      destination: destination(request.nextUrl.searchParams.get("next"), oidc.origin),
    });
    return response;
  } catch {
    // Provider errors can carry credentials, query parameters and token bodies.
    return failed(request, oidc);
  }
}

export async function finishOidc(request: NextRequest) {
  if (!isOidcNavigation(request, OIDC_CALLBACK)) return new NextResponse(null, { status: 403, headers });
  const { oidc } = webAuth();
  const browser = request.cookies.get(OIDC_COOKIE)?.value;
  const login = browser && pending.get(browser);
  if (browser) pending.delete(browser); // Consume before any await, including a failed exchange.
  const params = request.nextUrl.searchParams;
  if (!oidc || !onPublicOrigin(request, oidc) || !login || login.expires <= Date.now()
    || login.binding !== oidc.key.secret || params.has("error") || params.getAll("state").length !== 1
    || params.get("state") !== login.state || params.getAll("code").length !== 1 || !params.get("code")) {
    return failed(request, oidc);
  }
  try {
    // Next may see an internal HTTP listener. Only copy the response query.
    const callback = new URL(OIDC_CALLBACK, oidc.origin);
    callback.search = request.nextUrl.search;
    const tokens = await client.authorizationCodeGrant(await discover(oidc), callback, {
      expectedState: login.state, expectedNonce: login.nonce, pkceCodeVerifier: login.verifier,
    });
    const claims = tokens.claims();
    if (!claims || !oidc.subjects.includes(claims.sub)) return failed(request, oidc);
    const response = redirect(login.destination);
    response.cookies.set(oidcCookie());
    response.cookies.set(webSessionCookie(request, oidc.key));
    return response;
  } catch {
    return failed(request, oidc);
  }
}
