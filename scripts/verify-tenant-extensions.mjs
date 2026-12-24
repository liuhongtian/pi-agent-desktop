// Run without network or credentials during the Linux runtime image build.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { seedTenantExtensions } from "../bin/tenant-extensions.mjs";

const agentDir = mkdtempSync("/tmp/pi-defaults-");
try {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  seedTenantExtensions(agentDir);
  const loader = new DefaultResourceLoader({ cwd: "/workspace", agentDir });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const root = join(agentDir, "npm", "node_modules");
  const defaults = JSON.parse(readFileSync("/app/tenant-extensions/package.json", "utf8"));
  for (const [name, version] of Object.entries(defaults.dependencies)) {
    const manifest = join(root, name, "package.json");
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    assert.equal(pkg.version, version);
    for (const entry of pkg.pi.extensions) {
      assert.ok(extensions.some(e => e.path === join(root, name, entry)), name);
    }
    if (name === "pi-knowledge") {
      const require = createRequire(realpathSync(manifest));
      const db = require("better-sqlite3")(":memory:");
      db.close();
      require("tree-sitter-qmljs");
    }
    console.log(name, version);
  }
} finally {
  rmSync(agentDir, { recursive: true, force: true });
}
