import { NextResponse, type NextRequest } from "next/server";
import { withCors } from "@/tsgw/cors";
import { isApiRequestAllowed, isApiRequestHostAllowed } from "@/lib/request-security";
import { pageFramingHeaders } from "@/lib/frame-ancestors";
import { PI_WEB_SESSION_COOKIE } from "@/lib/web-auth";
import { authenticated, isOidcNavigation, OIDC_CALLBACK, OIDC_START, webAuth } from "@/tsgw/oidc";

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function proxy(request: NextRequest) {
  const response = request.nextUrl.pathname === "/login2"
    ? NextResponse.next()
    : withCors(request, () => routeRequest(request), isApiRequestAllowed);
  // Every page answer, the redirects and refusals included, says who may
  // frame it; see lib/frame-ancestors.ts. API answers are not pages.
  if (!isApiPath(request.nextUrl.pathname)) {
    for (const [key, value] of pageFramingHeaders()) response.headers.set(key, value);
  }
  return response;
}

function routeRequest(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  const isApiRequest = isApiPath(pathname);
  // Only the IdP return may arrive from another site. The route additionally
  // checks the configured public origin and consumes a browser-bound state.
  if (pathname === OIDC_CALLBACK && isOidcNavigation(request, OIDC_CALLBACK)) return NextResponse.next();
  const isTrustedRequest = isApiRequest
    ? isApiRequestAllowed(request)
    : isApiRequestHostAllowed(request);

  if (!isTrustedRequest) {
    if (!isApiRequest) {
      return new NextResponse("Untrusted request", { status: 403 });
    }
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  if (pathname === "/api/web-auth" || (pathname === OIDC_START && request.method === "GET")) {
    return NextResponse.next();
  }
  const auth = webAuth();
  const origin = auth.oidc?.origin ?? request.url;
  const signedIn = authenticated(auth, request.cookies.get(PI_WEB_SESSION_COOKIE)?.value);
  if (pathname === "/login") {
    return signedIn ? NextResponse.redirect(new URL("/", origin)) : NextResponse.next();
  }
  if (signedIn) return NextResponse.next();
  if (!isApiRequest) {
    const loginUrl = new URL("/login2", origin);
    if (search || pathname === "/debug") loginUrl.searchParams.set("next", `${pathname}${search}`);
    return NextResponse.redirect(loginUrl);
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "Cache-Control": "no-store", "X-Pi-Auth-Required": "1" },
  });
}

export const config = { matcher: ["/", "/login", "/login2", "/debug", "/api/:path*"] };
