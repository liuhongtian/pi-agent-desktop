import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

// Compose exec runs the CLI in another process. Share the controller's
// per-container key on its private tmpfs so a CLI apply keeps the same key.
function controllerKey() {
  const key = randomBytes(32).toString("hex");
  if (!process.env.PI_ENTERPRISE_FILE) return key;
  const file = "/tmp/pi-enterprise-key";
  try { writeFileSync(file,key,{mode:0o600,flag:"wx"}); }
  catch (err) { if (err.code !== "EEXIST") throw err; }
  const saved = readFileSync(file,"utf8");
  if (!/^[a-f0-9]{64}$/.test(saved)) throw new Error("Invalid controller key");
  return saved;
}
export const internalKey = controllerKey();
export const modelToken = password => createHmac("sha256", password).update("pi-model-gateway-v1").digest("hex");
const validName = s => /^[a-z][a-z0-9-]{0,31}$/.test(s);
const positive = v => Number.isSafeInteger(v) && v > 0;
const record = v => v && typeof v === "object" && !Array.isArray(v);
export function https(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Expected HTTPS URL");
  return value;
}

export function validate(config) {
  const { oidc, gateway, skills = {}, mcpServers = {} } = config;
  const check = ok => { if (!ok) throw new Error("Invalid enterprise configuration"); };
  check(record(config) && Object.keys(config).every(k => ["oidc","gateway","skills","mcpServers"].includes(k)));
  if (Object.hasOwn(config, "oidc")) {
    check(record(oidc) && typeof oidc.clientId === "string" && oidc.clientId && record(oidc.subjects));
    for (const field of ["issuer", "deviceEndpoint", "tokenEndpoint", "jwksUri"]) https(oidc[field]);
    const subs = Object.values(oidc.subjects);
    check(Object.keys(oidc.subjects).every(validName) && subs.every(s => typeof s === "string" && s) && new Set(subs).size === subs.length);
  }
  if (Object.hasOwn(config, "gateway")) {
    https(gateway.endpoint);
    check(typeof gateway.apiKey === "string" && gateway.apiKey && positive(gateway.monthlyTokens) &&
      record(gateway.quotas ?? {}) && Object.values(gateway.quotas ?? {}).every(n => n === 0 || positive(n)));
    check(Array.isArray(gateway.models) && gateway.models.length && new Set(gateway.models.map(m => m.id)).size === gateway.models.length);
    for (const m of gateway.models) {
      check(typeof m.id === "string" && /^[\w./:-]+$/.test(m.id) && positive(m.contextWindow) &&
        positive(m.maxTokens) && m.maxTokens <= m.contextWindow &&
        [m.input, m.output].every(n => Number.isFinite(n) && n >= 0));
    }
  }
  for (const entries of [skills, mcpServers]) check(record(entries) && Object.keys(entries).every(validName));
  check(Object.values(skills).every(v => typeof v === "string" && v.trim()));
  check(Object.values(mcpServers).every(v => record(v) && (v.command || v.url)));
  return config;
}

function loadConfig(file) {
  if (!file) return {};
  try { return validate(JSON.parse(readFileSync(file, "utf8"))); }
  catch {
    // A JSON parse error can include part of a secret. Never log the input.
    throw new Error("Cannot load PI_ENTERPRISE_FILE. Check permissions, JSON and enterprise settings.");
  }
}
export const enterprise = loadConfig(process.env.PI_ENTERPRISE_FILE);

export function profile({ gateway, skills, mcpServers }, password) {
  const provider = gateway && {
    baseUrl: "http://gateway:8081/v1", api: "openai-completions", apiKey: modelToken(password),
    models: gateway.models.map(({ id, input, output, contextWindow, maxTokens }) => ({
      id, name: id, contextWindow, maxTokens, cost: { input, output, cacheRead: input, cacheWrite: input },
    })),
  };
  const data = Buffer.from(JSON.stringify({ provider, skills, mcpServers })).toString("base64");
  if (data.length > 120000) throw new Error("Shared tenant profile too large");
  return data;
}
