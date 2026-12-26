import { desktopApiHeaders } from "./desktop-native";
import { activeId, instanceUrl, integratedRemote } from "./workspace-scope";
import { readRemoteWorkspaces, type RemoteWorkspace } from "./remote-workspaces";
import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "./app-prefs";

// Capture the host transport separately from the immutable document binding.
const hostFetch = typeof window !== "undefined" ? window.fetch?.bind(window) : undefined;
export const workspaceChanged = "pi-workspaces-changed";
export function catalog() {
  return readRemoteWorkspaces(getPrefJson(APP_PREF_KEYS.remoteWorkspaces));
}
export async function control(action: string, id?: string, data: Record<string, unknown> = {}) {
  const res = await hostFetch!("/api/workspaces", {
    method: "POST", headers: await desktopApiHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ action, id, ...data }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(result?.error ?? "failed");
  return result;
}
export async function saveCatalog(items: RemoteWorkspace[]) {
  await control("save", undefined, { items });
  setPrefJson(APP_PREF_KEYS.remoteWorkspaces, items);
  window.dispatchEvent(new Event(workspaceChanged));
}
export function onlineIds(): string[] {
  try { return JSON.parse(sessionStorage.getItem("pi-connected") ?? "[]"); } catch { return []; }
}
export function markOnline(id: string, online: boolean) {
  const next = new Set(onlineIds());
  if (online) next.add(id);
  else next.delete(id);
  sessionStorage.setItem("pi-connected", JSON.stringify([...next]));
  window.dispatchEvent(new Event(workspaceChanged));
}
export async function switchWorkspace(id: string, query = "") {
  if (id !== "local" && !catalog().some(item => item.id === id)) return;
  await control("select", id);
  sessionStorage.setItem("pi-navigation", "1");
  const path = id === "local" ? "/" : "/workspaces/" + id;
  window.location.replace(path + query);
}

export function workspaceFetch(id: string, path: string, init?: RequestInit) {
  return hostFetch!(instanceUrl(path, id), init);
}

// Only the local main webview's dedicated workspace document installs this
// adapter. It has no mutable "current server" and never retries on localhost.
const globalRoutes = new Set(["network-proxy", "network-proxy/test", "desktop/fonts", "phrases", "appearance/fonts", "appearance/chat-background", "updates", "custom-css"]);
export function routeWorkspaceRequest(value: string | URL, origin: string, id: string) {
  const url = new URL(value, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/api/")) return String(value);
  const path = url.pathname.slice(5);
  if (globalRoutes.has(path) || path.startsWith("updates/") || path.startsWith("workspaces/" + id + "/")) return String(value);
  return instanceUrl(url.pathname + url.search, id);
}

let installed = false;
export function bindWorkspaceDocument() {
  if (installed || !integratedRemote) return;
  installed = true;
  const route = (value: string | URL) => routeWorkspaceRequest(value, location.origin, activeId);
  const EventStream = window.EventSource;
  window.EventSource = class extends EventStream {
    constructor(url: string | URL, init?: EventSourceInit) { super(route(url), init); }
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(this: XMLHttpRequest, method: string, url: string | URL, ...args: unknown[]) {
    Reflect.apply(open, this, [method, route(url), ...args]);
  };
  window.fetch = async (input, init) => {
    const value = input instanceof Request ? input.url : input;
    const path = route(value);
    const target = path === String(value) ? input : input instanceof Request ? new Request(path, input) : path;
    const res = await hostFetch!(target, init);
    if (res.status === 401 && path.startsWith("/api/workspaces/" + activeId + "/")) {
      window.dispatchEvent(new Event("pi-workspace-auth-check"));
    }
    return res;
  };
}
