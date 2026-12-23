import { createServer } from "node:net";
import { getScheduler } from "./scheduled-tasks";
import { listTasks } from "./scheduled-tasks/store";
import { getSessionIdsWithUnsettledSubagentRuns } from "./subagent-runtime";
import { getTerminalStats } from "./terminal-manager";

// Called only by the lightweight listener inside a tenant's private Linux
// network namespace. Never expose scheduler or session data over HTTP.
export function tenantCanSleep(): boolean {
  if (globalThis.__piStartLocks?.size || globalThis.__piSessions?.size) return false;
  const queues = (globalThis as typeof globalThis & { __piComposerQueues?: Map<string, { items: unknown[] }> }).__piComposerQueues;
  if (queues && [...queues.values()].some(queue => queue.items.length)) return false;
  if (getTerminalStats().count || getSessionIdsWithUnsettledSubagentRuns().length) return false;
  if (getScheduler().activeRunCount()) return false;
  return !listTasks().some(task => task.enabled && task.schedule.kind !== "manual");
}

export function startTenantProbe(name: string) {
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    try { socket.end(tenantCanSleep() ? "idle" : "busy"); }
    catch { socket.end("busy"); }
  });
  server.on("error", () => console.error("[tenant] idle probe unavailable, keeping Pi active"));
  server.listen("\0" + name);
  server.unref();
}
