// Use disposable runtimes to test the gateway and Docker boundaries without
// a model, user data, a public domain, or a production build of Next.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import { changeAccount, composePlan, initialState } from "../scripts/tenants.mjs";

const development = process.argv.includes("--development");
const https = development || process.argv.includes("--https");
const state = initialState("pi.test", https ? "local" : "external");
const realPi = https || process.argv.includes("--pi");
let ca;
for (const name of ["alice", "bob"]) changeAccount(state, "add", name);
const image = state.project + ":fixture";
function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
}
function compose(...args) {
  const plan = composePlan(state);
  const gateway = plan.services.gateway;
  gateway.image = "pi-tenant-gateway:phase2-test";
  if (https) plan.services.caddy.ports = ["127.0.0.1::80", "127.0.0.1::443"];
  else gateway.ports = ["127.0.0.1::8080"];
  for (const [name, service] of Object.entries(plan.services)) {
    if (development && name.startsWith("pi-")) {
      service.image = process.env.PI_TEST_RUNTIME || service.image;
      service.environment.PI_TENANT_IDLE_SECONDS = "6";
    }
    if (name === "gateway" || realPi) continue;
    service.image = image;
    service.command = ["/fixture", name];
  }
  return docker(["compose", "-p", state.project, "-f", "-", ...args], JSON.stringify(plan));
}
async function up() {
  compose("up", "-d", "--pull", "never", "--remove-orphans");
  if (!https) return;
  for (let i = 0; i < 20; i++) {
    await wait(500);
    try {
      const current = compose("exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt");
      if (ca && ca !== current) break;
      ca = current;
      return;
    } catch { /* first boot generates the private CA */ }
  }
  console.error(compose("logs", "--tail", "10", "caddy"));
  throw new Error("Caddy CA missing or changed");
}
const entryPort = () => Number((https ? compose("port", "caddy", "443") : compose("port", "gateway", "8080")).split(":").at(-1));
const run = (user, ...args) => compose("exec", "-T", "pi-" + user, ...args);
function api(port, user, path, { password, cookie } = {}) {
  const host = user + ".pi.test";
  return new Promise((resolve, reject) => {
    const req = (https ? httpsRequest : request)({
      ...(https ? { ca, servername: host, agent: false } : {}),
      hostname: "127.0.0.1", port, path, method: password ? "POST" : "GET",
      headers: { Host: host, Origin: "https://" + host, "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    }, res => {
      if (path.endsWith("/events") && res.statusCode === 200) {
        res.once("data", chunk => {
          resolve({ status: res.statusCode, frame: chunk.toString() });
          res.destroy();
        });
        res.once("error", reject);
        res.once("end", () => reject(new Error("No SSE frame")));
        return;
      }
      res.resume();
      resolve({ status: res.statusCode, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on("error", reject);
    req.end(password ? JSON.stringify({ password }) : undefined);
  });
}

async function check(user, expected) {
  const port = entryPort();
  if (realPi) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const probe = await api(port, user, "/api/web-auth").catch(error => {
        if (https && expected === 421 && (error.code === "EPROTO" || error.code?.startsWith("ERR_SSL_"))
          && /alert/i.test(error.message)) return { status: 421 };
        if (https && expected === 421 && error.code !== "ECONNREFUSED" && error.code !== "ECONNRESET") throw error;
        return null;
      });
      if (probe?.status === 421 && expected === 421) return;
      if (probe?.status === 200 && expected !== 421) {
        const { password } = state.users.find(account => account.name === user);
        const login = await api(port, user, "/api/web-auth", { password });
        assert.equal(login.status, 200);
        assert.ok(login.cookie?.startsWith("__Host-pi_web_session="));
        assert.equal((await api(port, user, "/api/home", login)).status, 200);
        return login;
      }
      await wait(500);
    }
    console.error(compose("logs", "--tail", "15"));
    throw new Error("Unexpected Pi Web availability for " + user);
  }
  let result;
  for (let i = 0; i < 20; i++) {
    result = await new Promise(resolve => {
      const req = request({ hostname: "127.0.0.1", port, headers: { Host: user + ".pi.test" } }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve(res.statusCode === 200 ? text.trim() : res.statusCode));
      });
      req.setTimeout(2000, () => req.destroy());
      req.on("error", () => resolve("unavailable"));
      req.end();
    });
    if (result === expected) return;
    await wait(250);
  }
  console.error(compose("logs", "--tail", "5"));
  assert.equal(result, expected);
}

const fixture = `package main
import ("net/http"; "os"; "io"; "log")
func main() {
  http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, os.Args[1]) })
  log.Fatal(http.ListenAndServe(":30141", nil))
}`;
if (!realPi) docker(["build", "--pull=false", "-t", image, "-"], [
  "FROM golang:1.25-alpine AS build",
  "RUN echo " + Buffer.from(fixture).toString("base64") + " | base64 -d > /fixture.go && CGO_ENABLED=0 go build -o /fixture /fixture.go",
  "FROM alpine:3.22", "COPY --from=build /fixture /fixture",
  "RUN mkdir -p /home/node /workspace /app/.next/cache && chown 1000:1000 /home/node /workspace",
].join("\n"));
try {
  await up();
  const alice = await check("alice", "pi-alice");
  if (https) {
    const port = Number(compose("port", "caddy", "80").split(":").at(-1));
    const redirect = await new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, path: "/login", headers: { host: "alice.pi.test" } }, res => {
        res.resume();
        resolve([res.statusCode, res.headers.location]);
      });
      req.setTimeout(5000, () => req.destroy());
      req.on("error", reject);
      req.end();
    });
    assert.deepEqual(redirect, [308, "https://alice.pi.test/login"]);
  }
  const bob = await check("bob", "pi-bob");
  if (development) {
    const { verifyRemoteDevelopment } = await import("./tenant-development.mjs");
    await verifyRemoteDevelopment({ ca, port: entryPort(), alice, bob, compose });
  }
  await check("unknown", 421);
  if (realPi) {
    const port = entryPort();
    assert.equal((await api(port, "bob", "/api/sessions", alice)).status, 401);
    const stream = await api(port, "alice", "/api/agent/running/events", alice);
    assert.match(stream.frame, /^data: .*"runningSessionIds"/);
    for (const { name } of state.users) {
      run(name, "node", "-e", `
        const dir = require("node:fs").readdirSync("/tmp").find(n => n.startsWith("pi."));
        const preview = root => require(root + "/.next/prerender-manifest.json").preview.previewModeId;
        if (!dir || preview("/tmp/" + dir) === preview("/app")) process.exit(1);
      `);
    }
  }
  for (const user of ["alice", "bob"]) {
    assert.equal(run(user, "id", "-u"), "1000");
    run(user, "sh", "-ec", "test ! -e /var/run/docker.sock; test ! -e /workspace/marker; test ! -e /home/node/marker; echo " +
      user + " > /workspace/marker; cp /workspace/marker /home/node/marker");
  }
  const ip = run("bob", "hostname", "-i").split(" ")[0];
  assert.match(ip, /^\d+(\.\d+){3}$/);
  if (realPi) {
    run("alice", "node", "--input-type=module", "-e", `
      for (const url of ["http://${ip}:30141/", "http://gateway:8080/"]) {
        const response = await fetch(url, {signal: AbortSignal.timeout(2000)}).catch(() => null);
        if (response && !(${!https} && url.includes("gateway") && response.status === 403)) process.exit(1);
      }`);
  } else {
    assert.equal(run("alice", "wget", "-q", "-O", "-", "http://127.0.0.1:30141/"), "pi-alice");
    run("alice", "sh", "-ec", "! wget -q -T 2 -O - http://" + ip + ":30141/");
    run("alice", "sh", "-ec", "! wget -q -T 2 --header='Host: bob.pi.test' -O - http://gateway:8080/");
  }
  changeAccount(state, "disable", "alice");
  await up();
  await check("alice", 421);
  await check("bob", "pi-bob");
  changeAccount(state, "enable", "alice");
  await up();
  await check("alice", "pi-alice");
  if (realPi) {
    const port = entryPort();
    assert.equal((await api(port, "alice", "/api/home", alice)).status, 401);
  }
  for (const user of ["alice", "bob"]) {
    assert.equal(run(user, "cat", "/workspace/marker", "/home/node/marker"), user + "\n" + user);
  }
  console.log("Gateway routing, private volumes, network isolation, suspension and persistence passed");
} finally {
  // Only the random test project created above owns these disposable volumes.
  compose("down", "--volumes", "--remove-orphans");
  if (!realPi) docker(["image", "rm", image]);
}
