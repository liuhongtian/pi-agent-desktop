import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "@/lib/artifact-settings";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { preferences } from "@/lib/ui-preferences";

export const dynamic = "force-dynamic";

const enabled = () => process.env.PI_TENANT_WORKSPACE === "/workspace";
const current = () => preferences(readStored(getPiWebSettingsPath()).uiPreferences);
const reply = (values: unknown) => Response.json(values, { headers: { "Cache-Control": "private, no-store" } });

export function GET(req: Request) {
  if (!enabled()) return new Response(null, { status: 204 });
  if (!isApiRequestAllowed(req)) return new Response(null, { status: 403 });
  return reply(current());
}

export async function PATCH(req: Request) {
  if (!enabled() || !isApiRequestAllowed(req)) return new Response(null, { status: 403 });
  if (!hasJsonContentType(req)) return new Response(null, { status: 415 });
  const body = await req.text();
  if (body.length > 4096) return new Response(null, { status: 413 });
  let data;
  try { data = JSON.parse(body); }
  catch { return new Response(null, { status: 400 }); }
  const patch = preferences(data);
  if (!Object.keys(patch).length || Object.keys(patch).length !== Object.keys(data).length) {
    return new Response(null, { status: 400 });
  }
  // No await between reading and atomically updating the tenant's settings.
  const previous = current();
  const initial = new URL(req.url).searchParams.get("initial") === "1";
  const uiPreferences = initial ? { ...patch, ...previous } : { ...previous, ...patch };
  updatePiWebSettings({ uiPreferences });
  return reply(uiPreferences);
}
