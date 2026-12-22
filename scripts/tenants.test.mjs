import assert from "node:assert/strict";
import test from "node:test";
import { createWebSessionToken, isValidWebSessionToken } from "../lib/web-auth.ts";
import { changeAccount, composePlan, initialState } from "./tenants.mjs";

function pair() {
  const state = initialState("pi.example.com");
  for (const name of ["alice", "bob"]) changeAccount(state, "add", name);
  return state;
}

test("tenant API credentials, volumes, networks and gateway are scoped independently", () => {
  const state = pair();
  const plan = composePlan(state);
  const [a, b, gateway] = ["pi-alice", "pi-bob", "gateway"].map(n => plan.services[n]);
  const token = createWebSessionToken(a.environment.PI_WEB_PASSWORD);
  assert.equal(isValidWebSessionToken(token, a.environment.PI_WEB_PASSWORD), true);
  assert.equal(isValidWebSessionToken(token, b.environment.PI_WEB_PASSWORD), false);
  assert.deepEqual(JSON.parse(gateway.environment.PI_ROUTES), {
    "alice.pi.example.com": "pi-alice:30141", "bob.pi.example.com": "pi-bob:30141",
  });
  for (const runtime of [a, b]) {
    assert.equal(runtime.ports, undefined);
    assert.equal(runtime.user, "1000:1000");
    assert.equal(runtime.read_only, true);
    assert.deepEqual(runtime.cap_drop, ["ALL"]);
    assert.equal(runtime.volumes.length, 2);
    assert.ok(runtime.mem_limit && runtime.cpus && runtime.pids_limit);
    assert.ok(!JSON.stringify(gateway).includes(runtime.environment.PI_WEB_PASSWORD));
  }
  assert.ok(!a.volumes.some(v => b.volumes.includes(v)));
  assert.ok(!a.networks.some(v => b.networks.includes(v)));
  assert.ok(!JSON.stringify(plan).includes("docker.sock"));
});

test("disable drops the route and container, reactivation preserves volumes and invalidates old cookies", () => {
  const state = pair();
  const before = composePlan(state);
  const token = createWebSessionToken(state.users[0].password);
  changeAccount(state, "disable", "alice");
  const disabled = composePlan(state);
  assert.equal(disabled.services["pi-alice"], undefined);
  assert.ok(!disabled.services.gateway.environment.PI_ROUTES.includes("alice"));
  assert.deepEqual(disabled.volumes, before.volumes);
  changeAccount(state, "enable", "alice");
  assert.equal(isValidWebSessionToken(token, state.users[0].password), false);
  assert.deepEqual(composePlan(state).services["pi-bob"], before.services["pi-bob"]);
  const previous = state.users[0].password;
  changeAccount(state, "rotate", "alice");
  assert.notEqual(state.users[0].password, previous);
});

test("rejects duplicate users, credentials and invalid DNS labels", () => {
  const state = pair();
  for (const name of ["../admin", "alice", "a.b", "A", "x:80", "a-", "*"]) {
    assert.throws(() => changeAccount(state, "add", name));
  }
  assert.throws(() => initialState("pi.example.com/path"));
  state.users[1].password = state.users[0].password;
  assert.throws(() => composePlan(state));
});

test("only Caddy publishes ports, and only active accounts get named TLS sites", () => {
  const state = pair();
  const plan = composePlan(state);
  const { caddy, gateway } = plan.services;
  assert.deepEqual(caddy.ports, ["127.0.0.1:80:80", "127.0.0.1:443:443"]);
  assert.deepEqual(caddy.networks, ["ingress"]);
  assert.equal(gateway.ports, undefined);
  assert.equal(gateway.networks.ingress.interface_name, gateway.environment.PI_INGRESS_INTERFACE);
  assert.deepEqual(caddy.volumes, ["caddy-data:/data"]);
  assert.match(caddy.environment.PI_CADDYFILE, /tls internal/);
  assert.match(caddy.environment.PI_CADDYFILE, /alice\.pi\.example\.com, bob\.pi\.example\.com/);
  assert.doesNotMatch(JSON.stringify(caddy), /docker\.sock|PI_WEB_PASSWORD/);
  changeAccount(state, "disable", "alice");
  state.https = "public";
  const live = composePlan(state);
  assert.deepEqual(live.services.caddy.ports, ["80:80", "443:443"]);
  assert.doesNotMatch(live.services.caddy.environment.PI_CADDYFILE, /tls internal|alice|\*/);
  assert.match(live.services.caddy.environment.PI_CADDYFILE, /bob\.pi\.example\.com/);
  changeAccount(state, "disable", "bob");
  assert.equal(composePlan(state).services.caddy, undefined);
});

test("existing deployments retain their host-managed HTTPS proxy", () => {
  const state = pair();
  delete state.https;
  const { services } = composePlan(state);
  assert.equal(services.caddy, undefined);
  assert.deepEqual(services.gateway.ports, ["127.0.0.1:30880:8080"]);
  state.https = "invalid";
  assert.throws(() => composePlan(state));
});
