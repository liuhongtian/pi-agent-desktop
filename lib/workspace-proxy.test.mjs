import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { createWebSessionToken } from "./web-auth.ts";
import { hasInstanceAccess } from "./tenant-access.ts";
import { scopedKey, instanceUrl, workspaceId } from "./workspace-scope.ts";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { workspaceAuth, forwardWorkspace, workspacePath } = await jiti.import("./workspace-proxy.ts");
const { routeWorkspaceRequest } = await jiti.import("./workspace-client.ts");
const a = "a".repeat(32), b = "b".repeat(32);
const host = "http://127.0.0.1", origin = "https://pi.example:8443";

test("local keys survive, duplicate paths and ids remain distinct and only shared preferences stay local", () => {
  assert.equal(workspaceId("/workspaces/" + b), b);
  assert.equal(scopedKey("draft"), "draft");
  assert.notEqual(scopedKey("draft", a), scopedKey("draft", b));
  for (const path of ["/api/phrases","/api/appearance/fonts","/api/appearance/chat-background"]) {
    assert.equal(routeWorkspaceRequest(path, host, a), path);
  }
  for (const path of ["/api/agent/id/events","/api/files/a%20b?type=download","/api/terminal/id","/api/models","/api/knowledge","/api/git"]) {
    const url = routeWorkspaceRequest(path, host, a);
    assert.equal(routeWorkspaceRequest(url, host, a), url);
    assert.equal(workspacePath(a, new URL(url, host)), path);
    assert.equal(workspacePath(b, new URL(url, host)), null);
  }
  for (const path of ["/api/desktop/fonts","/api/relay","/api/files/a?type=import","/api/workspaces","/api/web-auth","/api/phrases"]) {
    assert.equal(workspacePath(a, new URL(instanceUrl(path,a),host)), null);
  }
});

test("tenant-only features require the actual signed tenant session", t => {
  const old = { ...process.env };
  t.after(() => { for (const k of ["PI_WEB_PASSWORD","PI_TENANT_WORKSPACE"]) {
    if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
  } });
  process.env.PI_TENANT_WORKSPACE = "/workspace";
  process.env.PI_WEB_PASSWORD = "private-for-test";
  const check = token => hasInstanceAccess(new Request(origin, { headers: { cookie: "pi_web_session=" + token } }));
  assert.equal(check(""), false);
  assert.equal(check(createWebSessionToken("another-tenant")), false);
  assert.equal(check(createWebSessionToken("private-for-test")), true);
});

test("two accounts, password and device flow, grants, header filtering and disconnect", async t => {
  const sent = [];
  let offline = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.origin, origin);
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("origin"), origin);
    assert.equal(init.headers.has("x-pi-desktop-token"), false);
    const cookie = init.headers.get("cookie");
    if (url.pathname === "/__sso/start") return Response.json({ code: "1234", url: "https://login.example", interval: 1 },
      { headers: { "set-cookie": "__Host-pi_sso=pending; Secure" } });
    if (url.pathname === "/__sso/poll") {
      assert.equal(cookie, "__Host-pi_sso=pending");
      return Response.json({}, { headers: { "set-cookie": "__Host-pi_sso=second; Secure" } });
    }
    if (url.pathname === "/api/web-auth") {
      if (init.method === "POST") return Response.json({}, { headers: { "set-cookie": "__Host-pi_web_session=first; Secure" } });
      return Response.json({ enabled: true, authenticated: !!cookie });
    }
    sent.push(cookie);
    if (offline) throw Error("offline");
    return new Response("data: hello\n\n", { headers: { "content-type":"text/event-stream", "set-cookie":"evil=1" } });
  });
  const auth = (id, action) => workspaceAuth(id, origin, action, "test");
  for (const id of [a,b]) assert.equal((await (await auth(id,"status")).json()).authenticated, false);
  assert.equal((await auth(b,"start")).status, 202);
  const grant = async (id, action) => (await auth(id,action)).headers.get("set-cookie").split(";")[0];
  const one = await grant(a,"password"), two = await grant(b,"poll");
  const send = (id, cookie) => forwardWorkspace(new Request(host + instanceUrl("/api/agent/id/events", id), {
    headers: { host: "127.0.0.1", cookie: "local=do-not-send; " + cookie, "x-pi-desktop-token":"never-send" },
  }), id);
  assert.equal((await send(a,two)).status, 403);
  const stream = await send(a,one);
  assert.equal(stream.headers.has("set-cookie"), false);
  assert.equal(await stream.text(), "data: hello\n\n");
  assert.equal((await send(b,two)).status, 200);
  assert.deepEqual(sent, ["__Host-pi_web_session=first","__Host-pi_sso=second"]);
  await auth(a,"disconnect");
  assert.equal((await send(a,one)).status, 401);
  offline = true;
  assert.equal((await send(b,two)).status, 502);
  assert.equal(sent.length, 3);
  await auth(b,"disconnect");
});
