// A document is bound to exactly one instance. Changing instances replaces
// the document, so even deferred callbacks and retries keep their old scope.
export function workspaceId(path: string) {
  return /^\/workspaces\/([a-f0-9]{32})\/?$/.exec(path)?.[1] ?? "local";
}
export const activeId = typeof window === "undefined" ? "local" : workspaceId(window.location?.pathname ?? "");
export const integratedRemote = activeId !== "local";

export function scopedKey(key: string, id = activeId) {
  return id === "local" ? key : "pi-instance:" + id + ":" + key;
}
export function instanceUrl(path: string, id = activeId) {
  if (id === "local" || path.startsWith("/api/workspaces/" + id + "/") || !path.startsWith("/api/")) return path;
  return "/api/workspaces/" + id + "/" + path.slice(5);
}
