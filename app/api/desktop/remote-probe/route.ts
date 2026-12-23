import tls from "node:tls";
import { EnvHttpProxyAgent } from "undici";
import { isDesktopApiRequestAllowed } from "@/lib/desktop-api-auth";
import { remoteOrigin } from "@/lib/remote-workspaces";

// No local cookies, desktop token or user-supplied headers cross this boundary.
export async function POST(request: Request) {
  if (!isDesktopApiRequestAllowed(request)) return Response.json({}, { status: 403 });
  const body = await request.json().catch(() => null);
  const origin = typeof body?.origin === "string" && remoteOrigin(body.origin);
  if (!origin) return Response.json({ error: "invalid" }, { status: 400 });
  const incompatible = () => Response.json({ error: "incompatible" }, { status: 422 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let dispatcher: EnvHttpProxyAgent | undefined;
  try {
    // Match the WebView's local CA trust without changing process-wide TLS.
    // Undici uses connect for direct connections and requestTls inside CONNECT.
    const ca = [...new Set([...tls.getCACertificates("default"), ...tls.getCACertificates("system")])];
    dispatcher = new EnvHttpProxyAgent({ connect: { ca }, requestTls: { ca }, allowH2: false });
    const options: RequestInit & { dispatcher: EnvHttpProxyAgent } = {
      dispatcher,
      signal: controller.signal, redirect: "manual", cache: "no-store", credentials: "omit",
    };
    const response = await fetch(origin + "/api/web-auth", options);
    if (!response.ok || !response.body) return incompatible();
    const reader = response.body.getReader();
    const bytes = new Uint8Array(4096);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) return incompatible();
      bytes.set(value, offset);
      offset += value.length;
    }
    const status = JSON.parse(new TextDecoder().decode(bytes.subarray(0, offset)));
    if (typeof status?.authenticated !== "boolean" || typeof status.enabled !== "boolean") return incompatible();
    if (!status.enabled) return Response.json({ error: "unprotected" }, { status: 422 });
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof SyntaxError) return incompatible();
    return Response.json({ error: "offline" }, { status: 502 });
  } finally {
    clearTimeout(timer);
    controller.abort();
    await dispatcher?.destroy();
  }
}
