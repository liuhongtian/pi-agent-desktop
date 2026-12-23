// Run after building the server images. Never use the operator's state volume.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { get } from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import { composePlan, initialState } from "../scripts/tenants.mjs";

const project = "pi-verify-" + randomBytes(6).toString("hex");
function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
}
const plan = JSON.parse(docker(["compose", "-p", project, "-f", "deploy/tenants/compose.yaml", "config", "--format", "json"]));
const { admin, gateway, runtime } = plan.services;
admin.image = process.env.PI_TEST_ADMIN || "pi-tenant-server-admin";
gateway.image = process.env.PI_TEST_GATEWAY || gateway.image;
for (const service of [admin, gateway, runtime]) { delete service.build; delete service.pull_policy; }
admin.environment.PI_HTTPS = "external";
admin.environment.PI_DOMAIN = "smoke.test";
admin.volumes = ["/var/run/docker.sock:/var/run/docker.sock", "tenant-state:/data/.pi-tenant-data"];
plan.volumes = { "tenant-state": {} };
// Exercise the real accounts-only Caddyfile without taking the operator's 443.
process.env.PI_CONTROL_NETWORK = admin.environment.PI_CONTROL_NETWORK;
const portal = composePlan({ ...initialState("smoke.test"), selfService: true }).services.caddy;
assert.ok(portal.networks.includes("control"));
plan.services.portal = { ...portal, networks: ["control"], depends_on: ["admin"],
  volumes: [], tmpfs: ["/data", "/config", "/tmp"], ports: ["127.0.0.1::443"] };
admin.ports = ["127.0.0.1::30883", "127.0.0.1::30884"];
function compose(...args) {
  return docker(["compose", "-p", project, "-f", "-", ...args], JSON.stringify(plan));
}
let child, revision = null, token;
const ports = {};
function post(path, body) {
  const port = path === "/manage" ? 30883 : 30884;
  const host = "127.0.0.1:" + port;
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: ports[port], path, method: "POST",
      headers: { Host: host, Origin: "http://" + host, "Content-Type": "application/json",
        ...(port === 30883 ? { Authorization: "Bearer " + token } : {}) } }, res => {
      let raw = "";
      res.on("data", data => { raw += data; });
      res.on("end", () => resolve({ code: res.statusCode, ...JSON.parse(raw) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
async function manage(action, options = {}) {
  const result = await post("/manage", { action, revision, ...options });
  assert.equal(result.code, 200, result.error);
  revision = result.revision;
  assert.equal(result.pending, false);
  return result.users;
}
try {
  compose("up", "-d", "--no-build", "--pull", "never", "--wait");
  for (const port of [30883, 30884]) ports[port] = compose("port", "admin", String(port)).split(":").at(-1);
  token = new URL(compose("exec", "-T", "admin", "cat", "/tmp/admin-url")).hash.slice(1);
  child = JSON.parse(compose("exec", "-T", "admin", "cat", "/data/.pi-tenant-data/accounts.json")).project;
  assert.match(child, /^pi-tenants-[a-f0-9]{12}$/);
  const exists = name => !!docker(["ps", "-aq", "--filter", "label=com.docker.compose.project=" + child,
    "--filter", "label=com.docker.compose.service=pi-" + name]);
  await manage("list");
  await manage("add", { name: "demo" });
  assert.ok(exists("demo"));
  await manage("disable", { name: "demo" });
  assert.ok(!exists("demo"));
  await manage("enable", { name: "demo" });
  assert.ok(exists("demo"));
  await manage("delete", { name: "demo", confirm: "demo" });
  assert.ok(!exists("demo"));
  await manage("selfService", { enabled: true });
  const ca = compose("exec", "-T", "portal", "cat", "/data/caddy/pki/authorities/local/root.crt");
  const tlsPort = compose("port", "portal", "443").split(":").at(-1);
  const host = "accounts.smoke.test";
  for (const [path, expected] of [["/", 200], ["/manage", 404]]) {
    await new Promise((resolve, reject) => {
      get({ ca, servername: host, hostname: "127.0.0.1", port: tlsPort, headers: { Host: host }, path }, res => {
        res.resume();
        if (res.statusCode === expected) resolve();
        else reject(new Error("Unexpected portal response " + res.statusCode));
      }).on("error", reject);
    });
  }
  const account = await post("/api/register", { name: "test" });
  assert.equal(account.code, 202);
  await wait(100);
  await manage("list");
  assert.ok(exists("test"));
  assert.equal((await post("/api/unregister", { name: "test", confirm: "test", password: account.password })).code, 202);
  await manage("list");
  assert.ok(!exists("test"));
  await manage("selfService", { enabled: false });
  assert.equal((await post("/api/register", { name: "stop" })).code, 404);
  console.log("Containerized admin and automatic user lifecycle passed");
} finally {
  compose("down", "--volumes");
  if (/^pi-tenants-[a-f0-9]{12}$/.test(child)) {
    const volumes = docker(["volume", "ls", "-q", "--filter", "label=com.docker.compose.project=" + child]);
    for (const name of volumes.split(/\s+/)) if (name.startsWith(child + "_pi-")) docker(["volume", "rm", name]);
  }
}
