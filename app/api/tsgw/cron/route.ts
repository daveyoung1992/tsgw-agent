import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { webAuth } from "@/tsgw/oidc";
import { cronCall } from "@/tsgw/cron/server";

const publicOps = new Set(["create", "update", "pause", "resume", "remove", "preview", "runNow", "rebind", "resolveDelivery", "markSeen"]);
const reads = new Set(["list", "get", "health", "history", "listNotices"]);
function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}
async function dispatch(request: Request, write: boolean) {
  const auth = webAuth();
  if ((!auth.password && !auth.oidc) || !isApiRequestAllowed(request)) return reply({ error: "Login required" }, 403);
  try {
    if (write) {
      const origin = request.headers.get("origin");
      if (!origin || new URL(origin).host !== request.headers.get("host") ||
        request.headers.get("x-pi-cron") !== "1" || !hasJsonContentType(request)) return reply({}, 403);
      if (Number(request.headers.get("content-length") ?? Infinity) > 32768) return reply({}, 413);
    }
    const data = write ? await request.json().catch(() => null) : Object.fromEntries(new URL(request.url).searchParams);
    if (!data || typeof data !== "object" || Array.isArray(data)) return reply({}, 400);
    const { action = "list", ...input } = data;
    if (!(write ? publicOps : reads).has(action)) return reply({}, 400);
    return reply(await cronCall(action, input));
  } catch (error) {
    const code = Number((error as { status?: number })?.status) || 503;
    return reply({ error: code === 503 ? "Cron unavailable" : "Cron request rejected" }, code);
  }
}
export async function GET(request: Request) { return dispatch(request, false); }
export async function POST(request: Request) { return dispatch(request, true); }
