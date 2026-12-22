// The only component which needs Docker privileges. Run on the deployment host.
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

// Give the CLI a writable manifest directory on tmpfs so it can rotate Next's
// preview secrets at every start. Keep all large assets on the read-only image.
const launch = `dir=$(mktemp -d /tmp/pi.XXXXXXXX)
cp -a /app/bin "$dir/"
ln -s /app/node_modules /app/lib /app/public /app/package.json /app/next.config.ts "$dir/"
mkdir "$dir/.next"
ln -s /app/.next/* "$dir/.next/"
cd "$dir"
exec node bin/pi-web.js`.replaceAll("$", "$$$$");

function caddyfile(hosts, local) {
  return `{
\tadmin off
\tpersist_config off
\tskip_install_trust
\tservers {
\t\tstrict_sni_host on
\t}
}

${hosts.join(", ")} {
${local ? "\ttls internal\n" : ""}\treverse_proxy gateway:8080
}
`;
}

export function changeAccount(state, action, name) {
  if (!name || !label.test(name)) throw new Error("Invalid account name");
  const account = state.users.find(user => user.name === name);
  if (action === "add") {
    if (account) throw new Error("Account exists. Never reuse an ID for another person.");
    state.users.push({ name, password: secret(), enabled: true });
  } else {
    if (!account) throw new Error("Unknown account");
    if (action === "rotate") account.password = secret();
    else if (action === "disable") account.enabled = false;
    else if (action === "enable") {
      if (account.enabled) throw new Error("Already enabled");
      account.password = secret();
      account.enabled = true;
    } else throw new Error("Unknown action");
  }
}

export function composePlan(state) {
  validateDomain(state.domain);
  // Existing installations use a host-managed TLS endpoint.
  const https = state.https ?? "external";
  if (!["local", "public", "external"].includes(https)) throw new Error("Invalid HTTPS mode");
  if (!/^pi-tenants-[a-f0-9]{12}$/.test(state.project)) throw new Error("Invalid project ID");
  const routes = {};
  const services = {};
  const networks = {};
  const volumes = {};
  const passwords = new Set();
  const common = {
    restart: "unless-stopped", cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
    read_only: true, logging: { driver: "local", options: { "max-size": "10m", "max-file": "3" } },
  };
  for (const { name, enabled, password } of state.users) {
    const service = "pi-" + name;
    if (typeof name !== "string" || !label.test(name) || typeof enabled !== "boolean"
      || typeof password !== "string" || !/^[a-f0-9]{64}$/.test(password)
      || passwords.has(password) || volumes[service + "-home"]) throw new Error("Invalid or duplicate account");
    passwords.add(password);
    volumes[service + "-home"] = {};
    volumes[service + "-work"] = {};
    if (!enabled) continue;
    const host = name + "." + state.domain;
    routes[host] = service + ":30141";
    networks[service] = { driver: "bridge" };
    services[service] = {
      ...common, image: "pi-tenant-runtime:local", user: "1000:1000", init: true,
      command: ["sh", "-ec", launch],
      networks: [service], cpus: 2, mem_limit: "2g", pids_limit: 256,
      tmpfs: ["/tmp:size=256m,mode=1777", "/app/.next/cache:size=128m,uid=1000,gid=1000"],
      volumes: [service + "-home:/home/node", service + "-work:/workspace"],
      environment: {
        HOME: "/home/node", PI_CODING_AGENT_DIR: "/home/node/.pi/agent",
        PI_WEB_HOSTNAME: "0.0.0.0", PI_WEB_ALLOWED_HOSTS: host,
        PI_WEB_PASSWORD: password, PI_WEB_SKIP_VERSION_CHECK: "1",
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
  const plan = { name: state.project, services, networks, volumes };
  if (https === "external") return plan;
  const gateway = services.gateway;
  delete gateway.ports;
  gateway.networks = Object.fromEntries(gateway.networks.map(n => [n, n === "ingress" ? { interface_name: "ingress0" } : {}]));
  gateway.environment.PI_INGRESS_INTERFACE = "ingress0";
  volumes["caddy-data"] = {};
  const hosts = Object.keys(routes);
  if (hosts.length) {
    const local = https === "local";
    const content = caddyfile(hosts, local);
    services.caddy = {
      ...common, image: "caddy:2-alpine", networks: ["ingress"], depends_on: ["gateway"],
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

export function runCompose(state, action, { quiet = false, dir = stateDir } = {}) {
  const args = {
    ca: ["exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt"],
    apply: ["up", "-d", "--pull", "never", "--remove-orphans"],
    check: ["config", "--quiet"],
    status: quiet ? ["ps", "--all", "--format", "json"] : ["ps"],
  }[action];
  if (!Array.isArray(args)) throw new Error("Unknown action. Run npm run tenants -- --help");
  if (action === "ca" && state.https !== "local") throw new Error("CA export requires local mode");
  const result = spawnSync("docker", ["compose", "-p", state.project, "-f", "-", ...args], {
    cwd: root, input: JSON.stringify(composePlan(state)), encoding: "utf8",
    stdio: quiet ? "pipe" : ["pipe", "inherit", "inherit"],
    timeout: quiet ? (action === "apply" ? 120000 : 10000) : undefined,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("Docker Compose failed");
  if (action === "apply") writeFileSync(join(dir, "applied"), revisionOf(state), { mode: 0o600 });
  return result.stdout;
}

async function main([action, arg, mode]) {
  if (action === "admin") {
    const { startAdmin } = await import("./tenant-admin.mjs");
    const { url } = await startAdmin();
    console.log("在部署主机的浏览器中打开以下管理链接，请勿转发。按 Ctrl+C 关闭管理服务。\n" + url);
    return;
  }
  if (!action || action === "--help") {
    console.log("npm run tenants -- admin | init <domain> [local|public|external] | https <mode> | ca | add|enable|disable|rotate <user> | list | check | apply | status");
    return;
  }
  if (action === "init") {
    saveAccounts(initialState(arg, mode), true);
    return;
  }
  const state = readAccounts();
  if (!state) throw new Error("Run npm run tenants -- init <domain> first");
  if (action === "list") {
    console.log("HTTPS:", state.https ?? "external");
    for (const user of state.users) console.log(user.name, user.enabled ? "enabled" : "disabled", "https://" + user.name + "." + state.domain);
    return;
  }
  if (["add", "enable", "disable", "rotate", "https"].includes(action)) {
    if (action === "https") {
      if (!arg) throw new Error("Expected local, public or external");
      state.https = arg;
    } else changeAccount(state, action, arg);
    saveAccounts(state, false);
    if (action !== "disable" && action !== "https") console.log("https://" + arg + "." + state.domain, state.users.find(u => u.name === arg).password);
    console.log("Pending changes. Run npm run tenants -- apply to enforce.");
    return;
  }
  runCompose(state, action);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
