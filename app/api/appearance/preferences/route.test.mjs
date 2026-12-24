import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createJiti } from "jiti";

const { GET, PATCH } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./route.ts");
const request = (body, query = "", headers = {}) => new Request("http://localhost/api/appearance/preferences" + query, {
  method: body ? "PATCH" : "GET",
  headers: { Host: "localhost", "Content-Type": "application/json", ...headers },
  body: body && JSON.stringify(body),
});

test("remote UI preferences are tenant-specific and bootstrap cannot replace saved values", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-ui-"));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of ["PI_TENANT_WORKSPACE", "PI_CODING_AGENT_DIR"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  delete process.env.PI_TENANT_WORKSPACE;
  process.env.PI_CODING_AGENT_DIR = join(root, "one");
  assert.equal(GET(request()).status, 204);
  assert.equal((await PATCH(request({ "pi-theme": "dark" }))).status, 403);
  process.env.PI_TENANT_WORKSPACE = "/workspace";
  assert.deepEqual(await GET(request()).json(), {});
  assert.equal((await PATCH(request({ "pi-locale": "zh-CN" }))).status, 200);
  await PATCH(request({ "pi-locale": "en", "pi-theme": "dark" }, "?initial=1"));
  await PATCH(request({ "pi-chat-content-font-size": "18" }));
  const saved = { "pi-locale": "zh-CN", "pi-theme": "dark", "pi-chat-content-font-size": "18" };
  assert.deepEqual(await GET(request()).json(), saved);
  for (const body of [{ "pi-theme": "invalid" }, { "pi-locale": "de" }, { "pi-chat-drafts-v1": "secret" },
    { "pi-chat-content-width": "2001" }, { "pi-web:remote-workspaces": "secret", "pi-theme": "light" },
    { "pi-palette-dark": "url(x)" }, { constructor: "x" }]) {
    assert.equal((await PATCH(request(body))).status, 400);
  }
  assert.equal((await PATCH(request({ "pi-theme": "light" }, "", { Origin: "https://other.example" }))).status, 403);
  assert.deepEqual(JSON.parse(await readFile(join(root, "one/pi-web/settings.json"), "utf8")).uiPreferences, saved);
  process.env.PI_CODING_AGENT_DIR = join(root, "two");
  assert.deepEqual(await GET(request()).json(), {});
});
