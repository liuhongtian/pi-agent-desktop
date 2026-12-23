// Account changes and rendering need no access to the Docker daemon.
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { enterprise, internalKey, profile } from "./enterprise/config.mjs";

const label = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/;
const root = fileURLToPath(new URL("../", import.meta.url));
export const stateDir = join(homedir(), ".pi-tenant-data");
const secret = () => randomBytes(32).toString("hex");

function validateDomain(domain) {
  if (typeof domain !== "string" || domain.length > 220 || !domain.includes(".") ||
    !domain.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new Error("Expected a DNS suffix, e.g. pi.example.com");
  }
}

export function initialState(domain, https = "local") {
  validateDomain(domain);
  if (!["local", "public", "external"].includes(https)) throw new Error("Expected local, public or external");
  return { domain, https, project: "pi-tenants-" + randomBytes(6).toString("hex"), users: [] };
}

// The DNS suffix stays port-free in accounts.json. Route the exact public
// authority so an arbitrary Host port cannot relax the gateway's Origin check.
export function publicAuthority(state) {
  const port = process.env.PI_PUBLIC_HTTPS_PORT;
  if (!port) return state.domain;
  if ((state.https ?? "external") !== "external" || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error("PI_PUBLIC_HTTPS_PORT requires external HTTPS and a port from 1 to 65535");
  }
  return state.domain + (port === "443" ? "" : ":" + port);
}

// Give the CLI a writable manifest directory on tmpfs so it can rotate Next's
// preview secrets at every start. Keep all large assets on the read-only image.
const launch = `dir=$(mktemp -d /tmp/pi.XXXXXXXX)
cp -a /app/bin "$dir/"
ln -s /app/node_modules /app/lib /app/public /app/package.json /app/next.config.ts "$dir/"
mkdir "$dir/.next"
ln -s /app/.next/* "$dir/.next/"
cd "$dir"
if [ ! -f bin/tenant-runtime.mjs ]; then
  echo "[tenant] legacy runtime image: rebuild to enable idle management" >&2
  exec node bin/pi-web.js
fi
exec node bin/tenant-runtime.mjs`.replaceAll("$", "$$$$");

function caddyfile(hosts, local, portal) {
  const tls = local ? "\ttls internal\n" : "";
  return `{
\tadmin off
\tpersist_config off
\tskip_install_trust
\tservers {
\t\tstrict_sni_host on
\t}
}

${hosts.length ? hosts.join(", ") + " {\n" + tls + "\treverse_proxy gateway:8080\n}" : ""}
${portal ? portal + " {\n" + tls + "\treverse_proxy admin:30884\n}" : ""}
`;
}

export function changeAccount(state, action, name) {
  if (typeof name !== "string" || !label.test(name)) throw new Error("Invalid account name");
  const account = state.users.find(user => user.name === name);
  if (action === "add") {
    if (account || name === "accounts" || state.retired?.includes(name)) throw new Error("Account unavailable");
    state.users.push({ name, password: secret(), enabled: true });
  } else {
    if (!account) throw new Error("Unknown account");
    if (action === "delete") {
      (state.retired ??= []).push(name);
      state.users.splice(state.users.indexOf(account), 1);
    } else if (action === "rotate") account.password = secret();
    else if (action === "disable") account.enabled = false;
    else if (action === "enable") {
      if (account.enabled) throw new Error("Already enabled");
      account.password = secret();
      account.enabled = true;
    } else throw new Error("Unknown action");
  }
}

export function composePlan(state, config = enterprise) {
  validateDomain(state.domain);
  const authority = publicAuthority(state);
  const idleSeconds = process.env.PI_TENANT_IDLE_SECONDS ?? "1800";
  if (!/^\d+$/.test(idleSeconds) || !Number.isSafeInteger(Number(idleSeconds))) {
    throw new Error("PI_TENANT_IDLE_SECONDS must be a non-negative integer");
  }
  // Existing installations use a host-managed TLS endpoint.
  const https = state.https ?? "external";
  if (!["local", "public", "external"].includes(https)) throw new Error("Invalid HTTPS mode");
  if (!/^pi-tenants-[a-f0-9]{12}$/.test(state.project)) throw new Error("Invalid project ID");
  const routes = {};
  const services = {};
  const networks = {};
  const volumes = {};
  const passwords = new Set();
  if (state.retired !== undefined && (!Array.isArray(state.retired) ||
    state.retired.some(n => typeof n !== "string" || !label.test(n)))) throw new Error("Invalid retired IDs");
  if (state.selfService !== undefined && typeof state.selfService !== "boolean") throw new Error("Invalid self-service setting");
  const common = {
    restart: "unless-stopped", cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
    read_only: true, logging: { driver: "local", options: { "max-size": "10m", "max-file": "3" } },
  };
  for (const { name, enabled, password } of state.users) {
    const service = "pi-" + name;
    if (typeof name !== "string" || !label.test(name) || typeof enabled !== "boolean"
      || typeof password !== "string" || !/^[a-f0-9]{64}$/.test(password)
      || state.retired?.includes(name) || (state.selfService && name === "accounts")
      || passwords.has(password) || volumes[service + "-home"]) throw new Error("Invalid or duplicate account");
    passwords.add(password);
    volumes[service + "-home"] = {};
    volumes[service + "-work"] = {};
    if (!enabled) continue;
    const host = name + "." + authority;
    routes[host] = service + ":30141";
    networks[service] = { driver: "bridge" };
    services[service] = {
      ...common, image: "pi-tenant-runtime:local", user: "1000:1000", init: true,
      command: ["sh", "-ec", launch],
      // A TCP-only liveness check leaves a sleeping worker asleep.
      healthcheck: { test: ["CMD", "node", "-e", "const s=require('net').connect(30141,'127.0.0.1',()=>s.end())"],
        interval: "30s", timeout: "5s", retries: 3 },
      networks: [service], cpus: 2, mem_limit: "2g", pids_limit: 256,
      tmpfs: ["/tmp:size=256m,mode=1777", "/app/.next/cache:size=128m,uid=1000,gid=1000"],
      volumes: [service + "-home:/home/node", service + "-work:/workspace"],
      environment: {
        HOME: "/home/node", PI_CODING_AGENT_DIR: "/home/node/.pi/agent",
        PI_TENANT_WORKSPACE: "/workspace", PI_TENANT_IDLE_SECONDS: idleSeconds,
        NPM_CONFIG_PREFIX: "/home/node/.local", NPM_CONFIG_CACHE: "/home/node/.npm",
        PATH: "/home/node/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        PI_WEB_HOSTNAME: "0.0.0.0", PI_WEB_ALLOWED_HOSTS: host,
        PI_WEB_PASSWORD: password, PI_WEB_SKIP_VERSION_CHECK: "1",
        ...(Object.keys(config).length ? { PI_SHARED_PROFILE: profile(config, password) } : {}),
      },
    };
  }
  // Keep a separate ingress bridge even when all accounts are disabled.
  services.gateway = {
    ...common, image: "pi-tenant-gateway:local", user: "65532:65532",
    ports: ["127.0.0.1:30880:8080"], cpus: 1, mem_limit: "256m", pids_limit: 128,
    networks: ["ingress", ...Object.keys(networks)],
    environment: { PI_ROUTES: JSON.stringify(routes) },
  };
  networks.ingress = { driver: "bridge" };
  if (config.oidc || config.gateway) {
    if (!process.env.PI_ENTERPRISE_NETWORK) throw new Error("Enterprise services require the Compose controller");
    networks.enterprise = { external: true, name: process.env.PI_ENTERPRISE_NETWORK };
    services.gateway.networks.push("enterprise");
    Object.assign(services.gateway.environment, {
      PI_ENTERPRISE_KEY: internalKey, PI_SSO: config.oidc ? "1" : "0", PI_MODELS: config.gateway ? "1" : "0",
    });
  }
  const plan = { name: state.project, services, networks, volumes };
  if (https === "external") return plan;
  const gateway = services.gateway;
  delete gateway.ports;
  gateway.networks = Object.fromEntries(gateway.networks.map(n => [n, n === "ingress" ? { interface_name: "ingress0" } : {}]));
  gateway.environment.PI_INGRESS_INTERFACE = "ingress0";
  volumes["caddy-data"] = {};
  const hosts = Object.keys(routes);
  const portal = !config.oidc && state.selfService && process.env.PI_CONTROL_NETWORK ? "accounts." + state.domain : null;
  if (hosts.length || portal) {
    const local = https === "local";
    const content = caddyfile(hosts, local, portal);
    if (portal) networks.control = { external: true, name: process.env.PI_CONTROL_NETWORK };
    services.caddy = {
      ...common, image: "caddy:2-alpine", networks: portal ? ["ingress", "control"] : ["ingress"], depends_on: ["gateway"],
      cap_add: ["NET_BIND_SERVICE"], mem_limit: "256m", pids_limit: 128,
      ports: [80, 443].map(p => (local ? "127.0.0.1:" : "") + p + ":" + p),
      volumes: ["caddy-data:/data"], tmpfs: ["/config", "/tmp"],
      // Compose can't mount inline configs on a read-only service.
      environment: { PI_CADDYFILE: content },
      entrypoint: ["sh", "-ec"],
      command: ['printf "%s" "$$PI_CADDYFILE" > /config/Caddyfile; exec caddy run --config /config/Caddyfile --adapter caddyfile'],
    };
  }
  return plan;
}

export function revisionOf(state) {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

export function readAccounts(dir = stateDir) {
  try {
    const state = JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8"));
    composePlan(state);
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function saveAccounts(state, create, dir = stateDir) {
  composePlan(state);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "accounts.json");
  const target = create ? file : file + "." + randomBytes(8).toString("hex");
  writeFileSync(target, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  if (!create) renameSync(target, file);
}

// Keep the manifest out of the checkout and stdout. JSON is valid Compose YAML.
export function renderCompose(state, dir = stateDir) {
  const plan = composePlan(state);
  const file = join(dir, "compose.yaml");
  const temp = file + "." + randomBytes(8).toString("hex");
  writeFileSync(temp, JSON.stringify(plan, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

export function reconcile(state, dir, compose = runCompose) {
  compose(state, "check", { quiet: true, dir });
  compose(state, "apply", { quiet: true, dir });
}

export function runCompose(state, action, { quiet = false, dir = stateDir } = {}) {
  const args = {
    ca: ["exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt"],
    apply: ["up", "-d", "--pull", "never", "--remove-orphans"],
    down: ["down", "--remove-orphans"],
    check: ["config", "--quiet"],
    status: quiet ? ["ps", "--all", "--format", "json"] : ["ps"],
  }[action];
  if (!Array.isArray(args)) throw new Error("Unknown action. Run npm run tenants -- --help");
  if (action === "ca" && state.https !== "local") throw new Error("CA export requires local mode");
  const result = spawnSync("docker", ["compose", "-p", state.project, "-f", "-", ...args], {
    cwd: root, input: JSON.stringify(composePlan(state)), encoding: "utf8",
    stdio: quiet ? "pipe" : ["pipe", "inherit", "inherit"],
    timeout: quiet ? ({ apply: 120000, down: 75000 }[action] ?? 10000) : undefined,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("Docker Compose failed");
  if (action === "apply") writeFileSync(join(dir, "applied"), revisionOf(state), { mode: 0o600 });
  return result.stdout;
}

async function main([action, arg, mode]) {
  const { audit } = await import("./enterprise/ledger.mjs");
  const cli = process.env.PI_CONTROL_NETWORK ? "docker compose exec admin node scripts/tenants.mjs" : "npm run tenants --";
  if (action === "admin") {
    const { startAdmin } = await import("./tenant-admin.mjs");
    const { startSelf } = await import("./tenant-self.mjs");
    await startSelf();
    const { url } = await startAdmin();
    console.log("在部署主机的浏览器中打开以下管理链接，请勿转发。按 Ctrl+C 关闭管理服务。\n" + url);
    return;
  }
  if (!action || action === "--help") {
    console.log(cli + " admin | init <domain> [local|public|external] | https <mode> | ca | add|enable|disable|rotate <user> | list | render | check | apply | status");
    return;
  }
  if (action === "init") {
    saveAccounts(initialState(arg, mode), true);
    audit(stateDir,"cli","init");
    return;
  }
  const state = readAccounts();
  if (!state) throw new Error(`Run ${cli} init <domain> first`);
  if (action === "render") {
    renderCompose(state);
    console.log(state.project, revisionOf(state));
    return;
  }
  if (action === "list") {
    console.log("HTTPS:", state.https ?? "external");
    for (const user of state.users) console.log(user.name, user.enabled ? "enabled" : "disabled", "https://" + user.name + "." + publicAuthority(state));
    return;
  }
  if (["add", "enable", "disable", "rotate", "https"].includes(action)) {
    if (action === "https") {
      if (!arg) throw new Error("Expected local, public or external");
      state.https = arg;
    } else changeAccount(state, action, arg);
    saveAccounts(state, false);
    audit(stateDir,"cli",action,arg);
    if (!enterprise.oidc && action !== "disable" && action !== "https") console.log("https://" + arg + "." + publicAuthority(state), state.users.find(u => u.name === arg).password);
    console.log(`Pending changes. Run ${cli} apply to enforce.`);
    return;
  }
  runCompose(state, action);
  if (action === "apply" || action === "down") audit(stateDir,"cli",action);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
