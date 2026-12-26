import { isDesktopApiRequestAllowed } from "@/lib/desktop-api-auth";
import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "@/lib/artifact-settings";
import { readRemoteWorkspaces } from "@/lib/remote-workspaces";
import { workspaceAuth } from "@/lib/workspace-proxy";
import { hasJsonContentType } from "@/lib/request-security";

export async function POST(req: Request) {
  if (!isDesktopApiRequestAllowed(req) || !hasJsonContentType(req)) return new Response(null, { status: 403 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body.action !== "string") return new Response(null, { status: 400 });
  const stored = readStored(getPiWebSettingsPath());
  const items = readRemoteWorkspaces(stored.desktopWorkspaces);
  if (body.action === "list") return Response.json({ items, initialized: Array.isArray(stored.desktopWorkspaces), last: stored.lastWorkspace });
  if (body.action === "save") {
    const next = readRemoteWorkspaces(body.items);
    if (!Array.isArray(body.items) || body.items.length !== next.length || next.length > 64 ||
        items.some(old => next.some(item => item.id === old.id && item.origin !== old.origin))) {
      return new Response(null, { status: 400 });
    }
    updatePiWebSettings({ desktopWorkspaces: next });
    for (const item of items) {
      if (!next.some(n => n.id === item.id)) await workspaceAuth(item.id, item.origin, "disconnect");
    }
    return Response.json({ ok: true });
  }
  const item = items.find(entry => entry.id === body.id);
  if (body.action === "select" && (item || body.id === "local")) {
    updatePiWebSettings({ lastWorkspace: body.id });
    return Response.json({ ok: true });
  }
  if (!item) return new Response(null, { status: 404 });
  return workspaceAuth(item.id, item.origin, body.action, body.password);
}
