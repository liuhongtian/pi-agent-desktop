// The only component which needs Docker privileges. Run on the deployment host.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const label = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/;
const root = fileURLToPath(new URL("../", import.meta.url));
const stateDir = join(homedir(), ".pi-tenant-data");
const file = join(stateDir, "accounts.json");
const secret = () => randomBytes(32).toString("hex");

function validateDomain(domain) {
  if (typeof domain !== "string" || domain.length > 220 || !domain.includes(".") ||
    !domain.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new Error("Expected a DNS suffix, e.g. pi.example.com");
  }
}

export function initialState(domain) {
  validateDomain(domain);
  return { domain, project: "pi-tenants-" + randomBytes(6).toString("hex"), users: [] };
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
  return { name: state.project, services, networks, volumes };
}

function main([action, arg]) {
  if (!action || action === "--help") {
    console.log("npm run tenants -- init <domain> | add|enable|disable|rotate <user> | list | check | apply | status");
    return;
  }
  if (action === "init") {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(initialState(arg)), { flag: "wx", mode: 0o600 });
    return;
  }
  const state = JSON.parse(readFileSync(file, "utf8"));
  if (action === "list") {
    for (const user of state.users) console.log(user.name, user.enabled ? "enabled" : "disabled", "https://" + user.name + "." + state.domain);
    return;
  }
  if (["add", "enable", "disable", "rotate"].includes(action)) {
    changeAccount(state, action, arg);
    composePlan(state);
    const tmp = file + "." + randomBytes(8).toString("hex");
    writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    if (action !== "disable") console.log("https://" + arg + "." + state.domain, state.users.find(u => u.name === arg).password);
    console.log("Pending changes. Run npm run tenants -- apply to enforce.");
    return;
  }
  const args = action === "apply" ? ["up", "-d", "--pull", "never", "--remove-orphans"] :
    action === "check" ? ["config", "--quiet"] : action === "status" ? ["ps"] : null;
  if (!args) throw new Error("Expected init, add, list, disable, enable, rotate, check, apply or status");
  const plan = composePlan(state);
  const result = spawnSync("docker", ["compose", "-p", state.project, "-f", "-", ...args], {
    cwd: root, input: JSON.stringify(plan), stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
