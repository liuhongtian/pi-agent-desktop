import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

function read(file, fallback) {
  try { return readFileSync(file, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; return fallback; }
}
function put(file, data) {
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

// Only remove entries previously distributed by this deployment. Keep personal
// keys (including unknown SDK fields), and refuse collisions on first install.
export function applyProfile(dir, encoded) {
  const manifest = join(dir, ".pi-enterprise.json");
  const previous = JSON.parse(read(manifest, "{}"));
  const next = encoded ? JSON.parse(Buffer.from(encoded, "base64").toString()) : {};
  if (!Object.keys(previous).length && !Object.keys(next).length) return;
  mkdirSync(dir, { recursive: true });
  const shared = values => Object.fromEntries(Object.entries(values ?? {}).map(([k,v]) => ["enterprise-" + k, v]));
  const managed = { providers: next.provider ? { enterprise: next.provider } : {}, mcpServers: shared(next.mcpServers), skills: shared(next.skills) };
  const writes = [];
  for (const [key, filename] of [["providers","models.json"], ["mcpServers","mcp.json"]]) {
    if (!previous[key]?.length && !Object.keys(managed[key]).length) continue;
    const file = join(dir, filename);
    const data = JSON.parse(read(file, "{}"));
    const entries = data[key] ??= {};
    if (Array.isArray(entries) || typeof entries !== "object" || Array.isArray(data)) throw new Error("Invalid " + filename);
    for (const k of previous[key] ?? []) delete entries[k];
    for (const [k,v] of Object.entries(managed[key])) {
      if (Object.hasOwn(entries,k) && JSON.stringify(entries[k]) !== JSON.stringify(v)) throw new Error("Enterprise configuration conflict: " + k);
      entries[k] = v;
    }
    writes.push(() => put(file, JSON.stringify(data,null,2) + "\n"));
  }
  for (const name of new Set([...(previous.skills ?? []), ...Object.keys(managed.skills)])) {
    if (!/^enterprise-[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error("Invalid managed skill");
    const folder = join(dir,"skills",name);
    const file = join(folder,"SKILL.md");
    const existing = read(file, null);
    const content = managed.skills[name];
    if (!previous.skills?.includes(name) && existing !== null && existing !== content) throw new Error("Enterprise skill conflict: " + name);
    if (content) writes.push(() => { mkdirSync(folder,{recursive:true}); put(file,content); });
    else if (existing !== null) writes.push(() => unlinkSync(file));
  }
  for (const write of writes) write();
  put(manifest, JSON.stringify(Object.fromEntries(Object.entries(managed).map(([key,values]) => [key,Object.keys(values)]))));
}
