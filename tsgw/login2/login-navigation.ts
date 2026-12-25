import { safeLoginDestination as resolveDestination } from "@/lib/login-destination";

export function isLoginPath(pathname: string): boolean {
  return /^\/(?:login2?|api\/web-auth)(?:\/|$)/i.test(pathname);
}

/** Keep next relative even when passing it through another login endpoint. */
export function safeLoginDestination(next: string | null, origin: string): string {
  const url = new URL(resolveDestination(next, origin), origin);
  // Normalizing dot segments can expose a network-path reference (e.g. /a/..//host).
  if (url.pathname.startsWith("//") || isLoginPath(url.pathname)) return "/";
  return url.pathname + url.search + url.hash;
}

export function oidcLoginHref(destination: string): string {
  return "/api/web-auth/oidc?" + new URLSearchParams({ next: destination });
}
