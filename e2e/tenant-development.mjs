// Called by tenant-isolation.mjs --development on its disposable HTTPS stack.
import assert from "node:assert/strict";
import { request } from "node:https";
import { setTimeout as wait } from "node:timers/promises";

export async function verifyRemoteDevelopment({ port, ca, alice, bob, compose }) {
  const cwd = "/workspace";
  async function api(path, body, method = body ? "POST" : "GET", other = false) {
    const host = (other ? "bob" : "alice") + ".pi.test";
    const payload = new Request("https://" + host + path, {
      method, body: body instanceof FormData ? body : JSON.stringify(body),
      headers: body instanceof FormData ? {} : { "Content-Type": "application/json" },
    });
    const bytes = Buffer.from(await payload.arrayBuffer());
    return new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, ca, servername: host, agent: false, method, path,
        headers: { Host: host, Origin: "https://" + host, "Sec-Fetch-Site": "same-origin", Cookie: (other ? bob : alice).cookie,
          "Content-Type": payload.headers.get("content-type"), "Content-Length": bytes.length } }, res => {
        const chunks = [];
        if (path.endsWith("/events") && res.statusCode === 200) {
          res.on("data", chunk => {
            chunks.push(chunk);
            const frame = Buffer.concat(chunks).toString().split("\n\n").slice(0, -1).find(part => part.includes("data: "));
            if (frame) {
              resolve(frame);
              res.destroy();
            }
          });
          res.on("error", reject);
          res.on("end", () => reject(new Error("Missing terminal output")));
          return;
        }
        res.on("data", chunk => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const data = Buffer.concat(chunks);
          if (res.statusCode >= 400) return reject(new Error(path + " " + res.statusCode + " " + data.toString().slice(0, 200)));
          try { resolve(path.includes("download") ? data : JSON.parse(data.toString() || "null")); }
          catch (err) { reject(err); }
        });
      });
      req.setTimeout(30000, () => req.destroy(new Error("Timeout " + path)));
      req.on("error", reject);
      req.end(bytes);
    });
  }
  assert.equal((await api("/api/default-cwd", {})).cwd, cwd);
  const data = Buffer.from([0, 13, 10, 255, 128, 42]);
  const upload = new FormData();
  upload.append("files", new Blob([data]), "binary.bin");
  const uploaded = await api("/api/files/workspace?type=upload&conflict=error", upload);
  assert.deepEqual(uploaded.uploaded, ["binary.bin"]);
  const download = "/api/files/workspace/binary.bin?type=download";
  assert.deepEqual(await api(download), data);
  await assert.rejects(api(download, undefined, "GET", true), /404|403/);
  const terminal = await api("/api/terminal", { cwd });
  const term = "/api/terminal/" + terminal.id;
  await api(term, { type: "resize", cols: 90, rows: 30 });
  const setup = [
    "mkdir -p ~/.pi/agent/skills/tenant-example ~/.pi/agent/extensions",
    "printf '%s\\n' '---' 'name: tenant-example' 'description: Fixture' '---' 'hello' > ~/.pi/agent/skills/tenant-example/SKILL.md",
    "echo 'export default function example() {}' > ~/.pi/agent/extensions/tenant-example.ts",
    "echo '{\"mcpServers\":{\"tenant-example\":{\"command\":\"node\",\"args\":[\"--version\"]}}}' > ~/.pi/agent/mcp.json",
    "test -z \"$PI_WEB_PASSWORD\" && test -w \"$HOME\" && command -v ssh && python3 -V && npm --version && touch tools-ok",
  ];
  await api(term, { type: "input", data: setup.join("\r") + "\r" });
  await api(term, { type: "input", data: "git init -q && git add binary.bin && git -c user.name=Test -c user.email=test@example.org commit -qm init && echo ready > ready.txt\r" });
  for (let n = 0; n < 30; n++) {
    try { await api("/api/files/workspace/ready.txt?type=download"); break; }
    catch (error) { if (n === 29) throw error; await wait(250); }
  }
  assert.equal((await api("/api/worktrees?cwd=/workspace&branches=1")).isGit, true);
  assert.match(await api(term + "/events"), /"type":"output".*git init/);
  await assert.rejects(api(term, undefined, "GET", true), /404/);
  await api("/api/files/workspace/tools-ok?type=download");
  await api("/api/git/status?cwd=/workspace");
  const tree = await api("/api/worktrees", { cwd, branch: "feature" });
  assert.match(tree.path, /^\/home\/node\/workspace-worktrees\//);
  for (const area of ["mcp", "skills", "plugins"]) {
    const path = "/api/" + area + "?cwd=/workspace";
    assert.match(JSON.stringify(await api(path)), /tenant-example/, area);
    assert.doesNotMatch(JSON.stringify(await api(path, undefined, "GET", true)), /tenant-example/, area);
  }
  assert.ok(Array.isArray((await api("/api/agent/tasks")).tasks));
  const { task } = await api("/api/scheduled-tasks", { cwd, name: "future", prompt: "test", enabled: true,
    schedule: { kind: "once", at: new Date(Date.now() + 3600000).toISOString() } });
  assert.ok(task.enabled);
  assert.equal((await api("/api/scheduled-tasks", undefined, "GET", true)).tasks.length, 0);
  const sleeps = () => (compose("logs", "pi-alice").match(/idle, releasing Pi worker/g) || []).length;
  const before = sleeps();
  await wait(16000);
  assert.equal(sleeps(), before, "active PTY and automatic schedule must prevent sleep");
  assert.equal((await api(term)).cwd, cwd);
  await api(term, undefined, "DELETE");
  await wait(16000);
  assert.equal(sleeps(), before, "scheduled work must keep the worker up");
  await api("/api/scheduled-tasks/" + task.id, undefined, "DELETE");
  for (let n = 0; n < 35 && sleeps() === before; n++) await wait(1000);
  assert.ok(sleeps() > before, "idle worker was not released");
  assert.deepEqual(await api(download), data, "wake must preserve files and login");
  console.log("Remote files, terminal, Git, extensions, tasks, idle protection and wake passed");
}
