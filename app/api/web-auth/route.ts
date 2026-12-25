import { NextRequest, NextResponse } from "next/server";
import {
  getAuthRetryAfterMs,
  recordAuthFailure,
  recordAuthSuccess,
  retryAfterSeconds,
} from "@/lib/auth-throttle";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getPiLoginSourceIp } from "@/tsgw/login2/server";
import { isValidWebPassword, PI_WEB_SESSION_COOKIE, webSessionCookie } from "@/lib/web-auth";
import { authenticated, oidcCookie, webAuth } from "@/tsgw/oidc";

export const dynamic = "force-dynamic";

function tooManyAttempts(retryAfterMs: number): NextResponse {
  return NextResponse.json(
    { error: "Too many failed attempts", retryAfterMs },
    {
      status: 429,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": String(retryAfterSeconds(retryAfterMs)),
      },
    },
  );
}

export async function GET(request: NextRequest) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const auth = webAuth();
  return NextResponse.json(
    {
      enabled: auth.enabled,
      authenticated: authenticated(auth, request.cookies.get(PI_WEB_SESSION_COOKIE)?.value),
      passwordEnabled: !!auth.password,
      oidcEnabled: !!auth.oidc,
      oidcDisplayName: auth.oidcDisplayName,
    },
    { headers: { "Cache-Control": "no-store", "X-Pi-Source-IP": getPiLoginSourceIp(request.headers) } },
  );
}

export async function POST(request: NextRequest) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  const { password } = webAuth();
  if (!password) {
    return NextResponse.json({ error: "Password authentication is disabled" }, { status: 404 });
  }

  const body = await request.json().catch(() => null) as { password?: unknown } | null;
  // Checked after the body is read: from here to recordAuthFailure() nothing
  // awaits, so attempts sent together cannot all pass the check before the
  // first failure is recorded.
  const retryAfterMs = getAuthRetryAfterMs();
  if (retryAfterMs > 0) {
    return tooManyAttempts(retryAfterMs);
  }
  if (!body || typeof body.password !== "string" || !isValidWebPassword(body.password, password.value)) {
    const delayMs = recordAuthFailure();
    console.warn(`[web-auth] Password authentication failed; next attempt blocked for ${delayMs}ms`);
    return NextResponse.json(
      { error: "Invalid password", retryAfterMs: delayMs },
      { status: 401, headers: {
        "Cache-Control": "no-store", "X-Pi-Auth-Required": "1", "Retry-After": String(retryAfterSeconds(delayMs)),
      } },
    );
  }

  recordAuthSuccess();
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(webSessionCookie(request, password.key));
  return response;
}

export async function DELETE(request: NextRequest) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(webSessionCookie(request));
  response.cookies.set(oidcCookie());
  return response;
}
