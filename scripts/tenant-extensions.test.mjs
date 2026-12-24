import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seedTenantExtensions } from "../bin/tenant-extensions.mjs";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const write = (file, data) => writeFileSync(file, JSON.stringify(data));

test("tenant defaults are installed once and respect personal package settings", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-extensions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = read(new URL("../deploy/tenants/extensions/package.json", import.meta.url));
  write(join(root, "package.json"), manifest);
  const names = Object.keys(manifest.dependencies);
  assert.equal(names.length, 5);
  for (const name of names) {
    const path = join(root, "node_modules", name);
    mkdirSync(path, { recursive: true });
    write(join(path, "package.json"), { name });
  }
  const agent = join(root, "agent");
  const settings = join(agent, "settings.json");
  seedTenantExtensions(agent, root);
  assert.deepEqual(read(settings).packages, names.map(name => "npm:" + name));
  for (const name of names) {
    assert.equal(read(join(agent, "npm", "node_modules", name, "package.json")).name, name);
  }
  write(settings, { packages: [] });
  seedTenantExtensions(agent, root);
  assert.deepEqual(read(settings).packages, []);

  const other = join(root, "other");
  mkdirSync(other);
  const saved = { source: "npm:@wechatbot/pi-agent@0.2.0", extensions: [] };
  write(join(other, "settings.json"), { theme: "light", packages: [saved, "npm:personal"] });
  seedTenantExtensions(other, root);
  assert.deepEqual(read(join(other, "settings.json")), {
    theme: "light", packages: [saved, "npm:personal", ...names.slice(1).map(name => "npm:" + name)],
  });
});
