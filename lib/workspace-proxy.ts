import { randomUUID } from "node:crypto";
import tls from "node:tls";
import { EnvHttpProxyAgent } from "undici";
import { remoteOrigin } from "./remote-workspaces";
import { isLocalRequest } from "./remote-access";
import { isApiRequestAllowed } from "./request-security";

type Connection = {
  origin: string;
  cookie?: string;
  grant: string;
  abort: AbortController;
  dispatcher: EnvHttpProxyAgent;
  ready: boolean;
};
const host = globalThis as typeof globalThis & { __piConnections?: Map<string, Connection> };
const connections = host.__piConnections ??= new Map<string, Connection>();
const validId = /^[0-9a-f]{32}$/;
const cookieName = "pi_workspace";
const prefix = (id: string) => "/api/workspaces/" + id + "/";
const api = new Set("agent agent-behavior artifacts auth cache-miss-notices calendar chat-attachments chat-downloads chat-folder chat-settings chat-workspace connections cwd default-cwd file-index files git home knowledge mcp models models-config plugins project-trust provider-usage scheduled-tasks session-title sessions skills subagents terminal tools worktrees".split(" "));

export function workspacePath(id: string, url: URL) {
  if (!validId.test(id) || !url.pathname.startsWith(prefix(id))) return null;
  const path = url.pathname.slice(prefix(id).length);
  const [root] = path.split("/");
  if (!api.has(root) || /[\\\x00-\x1f]/.test(path) || url.searchParams.getAll("type").includes("import")) return null;
  return "/api/" + path + url.search;
}

function connect(origin: string): Connection {
  const ca = [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])];
  return { origin, abort: new AbortController(), ready: false, grant: randomUUID(),
    dispatcher: new EnvHttpProxyAgent({ connect: { ca }, requestTls: { ca }, allowH2: false, bodyTimeout: 0 }) };
}

async function send(c: Connection, path: string, init: RequestInit, signal: AbortSignal) {
  const url = new URL(c.origin + path);
  if (url.origin !== c.origin) throw new Error("Invalid origin");
  const headers = new Headers(init.headers);
  headers.set("origin", c.origin);
  if (c.cookie) headers.set("cookie", c.cookie);
  const options: RequestInit & { dispatcher: EnvHttpProxyAgent; duplex: "half" } = {
    ...init, headers, dispatcher: c.dispatcher, duplex: "half", redirect: "error", credentials: "omit",
    cache: "no-store", signal: AbortSignal.any([signal, c.abort.signal]),
  };
  return fetch(url, options);
}

const failure = (error: string, status = 400) => Response.json({ error }, { status });
export async function workspaceAuth(id: string, origin: string, action: string, password?: string) {
  if (!validId.test(id) || typeof origin !== "string" || remoteOrigin(origin) !== origin) return failure("invalid");
  let c = connections.get(id);
  if (c && c.origin !== origin) return failure("invalid");
  if (action === "disconnect") {
    if (c) {
      const old = c;
      connections.delete(id);
      old.abort.abort();
      if (old.cookie) {
        const logout = connect(origin);
        logout.cookie = old.cookie;
        void send(logout, "/api/web-auth", { method: "DELETE" }, AbortSignal.timeout(5000))
          .then(res => res.body?.cancel()).catch(() => {}).finally(() => logout.dispatcher.destroy());
      }
      void old.dispatcher.destroy();
    }
    return Response.json({ ok: true }, { headers: { "Set-Cookie": cookieName + "=; HttpOnly; SameSite=Strict; Max-Age=0; Path=" + prefix(id) } });
  }
  if (!["status", "password", "start", "poll"].includes(action)) return failure("invalid");
  if (!c) {
    if (action !== "status") return failure("expired", 401);
    c = connect(origin);
    connections.set(id, c);
  }
  const signal = AbortSignal.timeout(18000);
  try {
    if (action !== "status") {
      if (c.ready) return failure("connected", 409);
      const login = action === "password";
      if (login && (!password || typeof password !== "string")) return failure("invalid");
      const res = await send(c, login ? "/api/web-auth" : "/__sso/" + action, {
        method: "POST", headers: { "content-type": "application/json" },
        body: login ? JSON.stringify({ password }) : "{}",
      }, signal);
      if (!res.ok) {
        await res.body?.cancel();
        return failure(res.status === 429 ? "throttled" : "denied", res.status);
      }
      const data = await res.json();
      const value = res.headers.getSetCookie().map(s => s.split(";")[0])
        .find(s => /^(?:__Host-pi_sso|__Host-pi_web_session|pi_web_session)=[^\s;,]+$/.test(s));
      if (value) c.cookie = value;
      if (!login && (action === "start" || res.status === 202)) {
        if (action === "start" && (typeof data.code !== "string" || new URL(data.url).protocol !== "https:")) return failure("invalid");
        return Response.json({ code: data.code, url: data.url, interval: Math.max(1, Number(data.interval) || 5) }, { status: 202 });
      }
    }
    const result = await send(c, "/api/web-auth", {}, signal);
    if (!result.ok) { await result.body?.cancel(); return failure("incompatible", 422); }
    const status = await result.json();
    if (status.enabled !== true || typeof status.authenticated !== "boolean") return failure("unprotected", 422);
    if (connections.get(id) !== c) return failure("expired", 401);
    c.ready = status.authenticated && !!c.cookie;
    if (!c.ready) {
      c.grant = randomUUID();
      return Response.json({ authenticated: false, sso: status.sso === true });
    }
    return Response.json({ authenticated: true }, { headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": cookieName + "=" + c.grant + "; HttpOnly; SameSite=Strict; Path=" + prefix(id),
    } });
  } catch {
    return failure("offline", 502);
  }
}

export async function forwardWorkspace(req: Request, id: string) {
  const c = connections.get(id);
  if (!c?.ready || !c.cookie) return failure("expired", 401);
  if (!isLocalRequest(req) || !isApiRequestAllowed(req) ||
      !req.headers.get("cookie")?.split(/;\s*/).includes(cookieName + "=" + c.grant)) return failure("forbidden", 403);
  const path = workspacePath(id, new URL(req.url));
  if (!path || !["GET","POST","PUT","PATCH","DELETE","HEAD"].includes(req.method)) return failure("forbidden", 403);
  const headers = new Headers();
  for (const key of ["content-type", "accept", "range", "last-event-id", "if-none-match", "if-modified-since"]) {
    const value = req.headers.get(key);
    if (value) headers.set(key, value);
  }
  try {
    const upstream = await send(c, path, { method: req.method, headers, body: req.body }, req.signal);
    const out = new Headers({ "cache-control": "private, no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'self'", "referrer-policy": "no-referrer" });
    for (const key of ["content-type", "content-disposition", "content-range", "accept-ranges", "retry-after", "etag"]) {
      const value = upstream.headers.get(key);
      if (value) out.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch { return failure("offline", 502); }
}
