import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startAdmin } from "./tenant-admin.mjs";
import { readAccounts, revisionOf } from "./tenants.mjs";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-admin-"));
  const calls = [];
  let fail = false;
  const { server, url } = await startAdmin({ port: 0, dir, compose(state, action) {
    calls.push(action);
    if (fail) throw new Error("sensitive internal details");
    if (action === "apply") writeFileSync(join(dir, "applied"), revisionOf(state));
    return JSON.stringify({ Service: "pi-alice", State: "running", Health: "healthy", Extra: "private" });
  } });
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
  return { dir, origin, token, call, calls, offline: () => { fail = true; } };
}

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
  assert.ok(added.pending);
  assert.equal(added.credential.password, readAccounts(dir).users[0].password);
  assert.equal(added.users[0].runtime, "healthy");
  await call("disable", "alice", { revision: first.revision }, {}, 409);
  await call("add", "alice", {}, {}, 400);
  await call("delete", "alice", {}, {}, 400);
  const list = await call("list");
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
  offline();
  assert.equal((await call("list")).available, false);
  const error = await call("apply", null, {}, {}, 503);
  assert.ok(!error.error.includes("sensitive"));
});
