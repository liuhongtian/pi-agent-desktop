import { isLocalRequest } from "./remote-access.ts";
import { hasRelayMark } from "./relay/mark.ts";
import { isValidWebSessionToken, PI_WEB_SESSION_COOKIE } from "./web-auth.ts";

// Both gateway modes supply the tenant's internal web session. Never
// extend this permission to a LAN listener, a relay, or native file APIs.
export function hasInstanceAccess(req: Request) {
  if (process.env.PI_TENANT_WORKSPACE !== "/workspace") return isLocalRequest(req);
  if (hasRelayMark(req)) return false;
  const key = PI_WEB_SESSION_COOKIE + "=";
  const token = req.headers.get("cookie")?.split(/;\s*/).find(c => c.startsWith(key))?.slice(key.length);
  return isValidWebSessionToken(token);
}
