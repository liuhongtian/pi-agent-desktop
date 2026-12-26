import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { renewTerminalLease } from "@/lib/terminal-manager";

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req) || !hasJsonContentType(req)) return new Response(null, { status: 403 });
  const ids = await req.json().catch(() => null);
  if (!Array.isArray(ids) || ids.length > 128 || ids.some(id => typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id))) {
    return new Response(null, { status: 400 });
  }
  for (const id of ids) renewTerminalLease(id);
  return new Response(null, { status: 204 });
}
