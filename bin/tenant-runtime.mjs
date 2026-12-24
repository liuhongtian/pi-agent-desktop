// Lightweight tenant listener. Pipe raw TCP so uploads, PTY streams, SSE and
// backpressure have exactly the same semantics as a direct Next connection.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { applyProfile } from "./tenant-profile.mjs";
import { seedTenantExtensions } from "./tenant-extensions.mjs";

if (process.env.PI_CODING_AGENT_DIR && process.env.PI_TENANT_WORKSPACE) {
  applyProfile(process.env.PI_CODING_AGENT_DIR, process.env.PI_SHARED_PROFILE);
  seedTenantExtensions(process.env.PI_CODING_AGENT_DIR);
  delete process.env.PI_SHARED_PROFILE;
}

const seconds = Number(process.env.PI_TENANT_IDLE_SECONDS ?? 1800);
if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("Invalid PI_TENANT_IDLE_SECONDS");
let worker, stopping, probing = false, active = 0, last = Date.now();
function start() {
  // Boot even without a client after a container restart: persisted schedules
  // have to be picked up before the first interactive login.
  const socket = "\0pi-idle-" + randomUUID();
  const child = spawn(process.execPath, ["bin/pi-web.js"], {
    stdio: "inherit", env: { ...process.env, PORT: "30142", PI_TENANT_PROBE: socket.slice(1) },
  });
  worker = { child, socket };
  last = Date.now();
  child.once("exit", () => {
    if (!stopping) process.exit(1); // Docker restarts the scheduler after a crash.
    worker = undefined;
    stopping = undefined;
  });
  console.log("[tenant] starting Pi");
}

async function checkIdle() {
  if (probing || !worker || stopping || active || Date.now() - last < seconds * 1000) return;
  probing = true;
  const current = worker, stamp = last;
  const probe = createConnection(current.socket);
  probe.setTimeout(5000, () => probe.destroy(new Error("probe timeout")));
  try {
    const [answer] = await once(probe, "data");
    if (answer.toString() !== "idle" || worker !== current || active || stamp !== last) return;
    console.log("[tenant] idle, releasing Pi worker");
    stopping = once(current.child, "exit");
    current.child.kill("SIGTERM");
  } catch { /* Missing or failed probes must never authorize shutdown. */ }
  finally { probe.destroy(); probing = false; }
}

const server = createServer(client => {
  client.on("error", () => client.destroy());
  client.setTimeout(15000, () => client.destroy());
  client.once("readable", async () => {
    if (!client.readableLength || client.destroyed) return client.destroy();
    client.setTimeout(0);
    active++;
    let upstream;
    client.once("close", () => {
      upstream?.destroy();
      active--;
      last = Date.now();
    });
    if (stopping) await stopping;
    if (client.destroyed) return;
    if (!worker) start();
    // Never replay an HTTP request. Only retry establishment before piping data.
    for (let attempt = 0; attempt < 200 && !client.destroyed; attempt++) {
      upstream = createConnection(30142, "127.0.0.1");
      try { await once(upstream, "connect"); }
      catch { await delay(100); continue; }
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.end());
      client.pipe(upstream).pipe(client);
      return;
    }
    client.destroy();
  });
});
start();
server.listen(30141, "0.0.0.0");
if (seconds) setInterval(checkIdle, Math.min(30000, seconds * 1000)).unref();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
  server.close();
  if (!worker) process.exit(0);
  stopping ??= once(worker.child, "exit");
  stopping.then(() => process.exit(0));
  worker.child.kill(signal);
});
