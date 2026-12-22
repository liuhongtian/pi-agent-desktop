// Use disposable runtimes to test the gateway and Docker boundaries without
// a model, user data, a public domain, or a production build of Next.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { changeAccount, composePlan, initialState } from "../scripts/tenants.mjs";

const state = initialState("pi.test");
const realPi = process.argv.includes("--pi");
for (const name of ["alice", "bob"]) changeAccount(state, "add", name);
const image = state.project + ":fixture";
function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
}
function compose(...args) {
  const plan = composePlan(state);
  const gateway = plan.services.gateway;
  gateway.image = "pi-tenant-gateway:phase2-test";
  gateway.ports = ["127.0.0.1::8080"];
  for (const [name, service] of Object.entries(plan.services)) {
    if (name === "gateway" || realPi) continue;
    service.image = image;
    service.command = ["/fixture", name];
  }
  return docker(["compose", "-p", state.project, "-f", "-", ...args], JSON.stringify(plan));
}
const up = () => compose("up", "-d", "--pull", "never", "--remove-orphans");
const run = (user, ...args) => compose("exec", "-T", "pi-" + user, ...args);
function api(port, user, path, { password, cookie } = {}) {
  const host = user + ".pi.test";
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port, path, method: password ? "POST" : "GET",
      headers: { Host: host, Origin: "https://" + host, "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    }, res => {
      res.resume();
      resolve({ status: res.statusCode, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on("error", reject);
    req.end(password ? JSON.stringify({ password }) : undefined);
  });
}

async function check(user, expected) {
  const port = Number(compose("port", "gateway", "8080").split(":").at(-1));
  if (realPi) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const probe = await api(port, user, "/api/web-auth").catch(() => null);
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
  up();
  const alice = await check("alice", "pi-alice");
  await check("bob", "pi-bob");
  await check("unknown", 421);
  if (realPi) {
    const port = Number(compose("port", "gateway", "8080").split(":").at(-1));
    assert.equal((await api(port, "bob", "/api/sessions", alice)).status, 401);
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
        if (response && !(url.includes("gateway") && response.status === 403)) process.exit(1);
      }`);
  } else {
    assert.equal(run("alice", "wget", "-q", "-O", "-", "http://127.0.0.1:30141/"), "pi-alice");
    run("alice", "sh", "-ec", "! wget -q -T 2 -O - http://" + ip + ":30141/");
    run("alice", "sh", "-ec", "! wget -q -T 2 --header='Host: bob.pi.test' -O - http://gateway:8080/");
  }
  changeAccount(state, "disable", "alice");
  up();
  await check("alice", 421);
  await check("bob", "pi-bob");
  changeAccount(state, "enable", "alice");
  up();
  await check("alice", "pi-alice");
  if (realPi) {
    const port = Number(compose("port", "gateway", "8080").split(":").at(-1));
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
