import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startAdmin } from "./tenant-admin.mjs";
import { startSelf } from "./tenant-self.mjs";
import { composePlan, initialState, readAccounts, revisionOf, saveAccounts } from "./tenants.mjs";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-admin-"));
  const calls = [];
  let fail = false;
  function compose(state, action) {
    calls.push(action);
    if (fail) throw new Error("sensitive internal details");
    if (action === "apply") writeFileSync(join(dir, "applied"), revisionOf(state));
    return JSON.stringify({ Service: "pi-alice", State: "running", Health: "healthy", Extra: "private" });
  }
  const { server, url } = await startAdmin({ port: 0, dir, compose });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const origin = new URL(url).origin;
  const token = new URL(url).hash.slice(1);
  let revision = null;
  async function call(action, name, options = {}, headers = {}, status = 200) {
    const res = await fetch(origin + "/manage", {
      method: "POST", headers: { origin, authorization: "Bearer " + token, "content-type": "application/json", ...headers },
      body: JSON.stringify({ action, name, revision, ...options }),
    });
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const data = await res.json();
    if (res.ok) revision = data.revision;
    return data;
  }
  return { dir, origin, token, call, calls, compose, offline: () => { fail = true; } };
}

test("FRP publishes only the configured authority across management, registration and routes", async t => {
  const prev = process.env.PI_PUBLIC_HTTPS_PORT;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_PUBLIC_HTTPS_PORT;
    else process.env.PI_PUBLIC_HTTPS_PORT = prev;
  });
  process.env.PI_PUBLIC_HTTPS_PORT = "8443";
  const { dir, compose, call } = await fixture(t);
  const state = initialState("pi.liuhongtian.com","external");
  saveAccounts(state,true,dir);
  await call("list");
  const admin = await call("selfService",null,{enabled:true});
  assert.equal(admin.portal,"https://accounts.pi.liuhongtian.com:8443");
  const self = await startSelf({dir,compose,port:0});
  t.after(()=>self.close());
  const origin = "http://127.0.0.1:" + self.address().port;
  const result = await fetch(origin+"/api/register",{method:"POST",headers:{origin,"content-type":"application/json"},
    body:JSON.stringify({name:"alice"})});
  assert.equal(result.status,202);
  const address = "alice.pi.liuhongtian.com:8443";
  assert.equal((await result.json()).origin,"https://"+address);
  assert.equal((await call("list")).users[0].origin,"https://"+address);
  const {services} = composePlan(readAccounts(dir));
  assert.deepEqual(JSON.parse(services.gateway.environment.PI_ROUTES),{[address]:"pi-alice:30141"});
  assert.equal(services["pi-alice"].environment.PI_WEB_ALLOWED_HOSTS,address);
  assert.deepEqual(services.gateway.ports,["127.0.0.1:30880:8080"]);
  assert.equal(services.caddy,undefined);
  assert.throws(()=>composePlan(initialState("pi.test","public")));
  for (const value of ["0","65536","8443:443"]) {
    process.env.PI_PUBLIC_HTTPS_PORT = value;
    assert.throws(()=>composePlan(state));
  }
});

test("admin shell contains no credential and management requires exact origin and process token", async t => {
  const { origin, token, call, calls } = await fixture(t);
  for (const path of ["/", "/admin.js", "/theme.css"]) {
    const res = await fetch(origin + path);
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes(token));
  }
  assert.equal((await fetch(origin + "/manage")).status, 404);
  for (const headers of [{ authorization: "" }, { origin: "https://alice.pi.test" }, { "content-type": "text/plain" }]) {
    await call("list", null, {}, headers, 403);
  }
  assert.deepEqual(calls, []);
});

test("account lifecycle, redaction, conflict detection and deployment errors", async t => {
  const { call, dir, calls, offline } = await fixture(t);
  assert.equal((await call("list")).initialized, false);
  const first = await call("init", null, { domain: "pi.test" });
  assert.equal(first.https, "local");
  await call("add", "../bob", {}, {}, 400);
  const added = await call("add", "alice");
  assert.equal(added.pending, false);
  assert.deepEqual(calls.slice(-3), ["check", "apply", "status"]);
  assert.equal(added.credential.password, readAccounts(dir).users[0].password);
  assert.equal(added.users[0].runtime, "healthy");
  await call("disable", "alice", { revision: first.revision }, {}, 409);
  await call("add", "alice", {}, {}, 400);
  await call("delete", "alice", {}, {}, 400);
  const list = await call("list");
  assert.equal(list.enterprise.events[0].action, "add");
  assert.equal(list.enterprise.events[0].target, "alice");
  assert.ok(!JSON.stringify(list).includes(added.credential.password));
  assert.ok(!JSON.stringify(list).includes("private"));
  assert.equal((await call("apply")).pending, false);
  assert.deepEqual(calls.slice(-3), ["check", "apply", "status"]);
  const rotated = await call("rotate", "alice");
  assert.notEqual(rotated.credential.password, added.credential.password);
  const disabled = await call("disable", "alice");
  assert.equal(disabled.credential, undefined);
  assert.equal(disabled.users[0].enabled, false);
  await call("rotate", "alice", {}, {}, 400);
  assert.notEqual((await call("enable", "alice")).credential.password, rotated.credential.password);
  assert.deepEqual((await call("delete", "alice", { confirm: "alice" })).users, []);
  assert.deepEqual(calls.slice(-3), ["check", "apply", "status"]);
  await call("add", "alice", {}, {}, 400);
  offline();
  assert.equal((await call("list")).available, false);
  const error = await call("apply", null, {}, {}, 503);
  assert.ok(!error.error.includes("sensitive"));
  await call("add", "bob", {}, {}, 503);
  const pending = await call("list");
  assert.ok(pending.pending);
  assert.equal(pending.enterprise.events[0].action, "sync.failed");
});

test("self-service requires opt-in, isolates admin routes and verifies the account password before removal", async t => {
  const { dir, compose, call, calls } = await fixture(t);
  const server = await startSelf({ dir, compose, port: 0, limit: 1 });
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  async function post(path, body, code, from = origin) {
    const res = await fetch(origin + path, { method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(res.status, code);
    return res.json();
  }
  await call("init", null, { domain: "pi.test" });
  await post("/api/register", { name: "alice" }, 404);
  await call("selfService", null, { enabled: true });
  assert.equal((await fetch(origin)).status, 200);
  await post("/manage", { action: "list" }, 404);
  await post("/api/register", { name: "alice" }, 403, "https://evil.test");
  await post("/api/register", { name: "accounts" }, 400);
  const user = await post("/api/register", { name: "alice", enabled: false, password: "weak" }, 202);
  assert.equal(user.origin, "https://alice.pi.test");
  assert.match(user.password, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls.slice(-2), ["check", "apply"]);
  await post("/api/register", { name: "bob" }, 409);
  const body = { name: "alice", password: user.password, confirm: "alice" };
  await post("/api/unregister", { ...body, password: "0".repeat(64) }, 403);
  await post("/api/unregister", { ...body, confirm: "bob" }, 403);
  await call("list");
  await call("selfService", null, { enabled: false });
  await post("/api/unregister", body, 404);
  assert.ok(composePlan(readAccounts(dir)).services["pi-alice"]);
  await call("selfService", null, { enabled: true });
  await post("/api/unregister", body, 202);
  assert.deepEqual(calls.slice(-2), ["check", "apply"]);
  assert.equal(composePlan(readAccounts(dir)).services["pi-alice"], undefined);
  await post("/api/register", { name: "alice" }, 400);
});
