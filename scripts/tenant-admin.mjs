import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { changeAccount, initialState, readAccounts, revisionOf, runCompose, saveAccounts, stateDir } from "./tenants.mjs";

function overview(state, dir, compose) {
  if (!state) return { initialized: false, revision: null };
  const revision = revisionOf(state);
  let applied;
  try { applied = readFileSync(join(dir, "applied"), "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const containers = new Map();
  let available = false;
  try {
    const output = compose(state, "status", { quiet: true, dir }).trim();
    const rows = output.startsWith("[") ? JSON.parse(output) : output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    for (const row of rows) {
      if (row.Project && row.Project !== state.project) continue;
      containers.set(row.Service, row.Health || row.State);
    }
    available = true;
  } catch { /* Account management remains available while Docker is offline. */ }
  return {
    initialized: true, revision, domain: state.domain, https: state.https ?? "external",
    pending: applied !== revision, available,
    gateway: containers.get("gateway") ?? null, caddy: containers.get("caddy") ?? null,
    users: state.users.map(({ name, enabled }) => ({
      name, enabled, origin: "https://" + name + "." + state.domain,
      runtime: containers.get("pi-" + name) ?? null,
    })),
  };
}

function authorized(header, token) {
  const actual = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Runs only on the deployment host. Never mount this server in Next or the gateway.
export async function startAdmin({ port = 30883, dir = stateDir, compose = runCompose } = {}) {
  const token = randomBytes(32).toString("hex");
  const assets = new Map([
    ["/", ["text/html", "index.html"]],
    ["/admin.js", ["text/javascript", "admin.js"]],
    ["/theme.css", ["text/css", "../../../app/native-theme.css"]],
  ]);
  const server = createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address().port;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    function send(status, data) {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    }
    try {
      if (req.headers.host !== host) return send(403, {});
      if (req.method === "GET" && assets.has(req.url)) {
        const [type, file] = assets.get(req.url);
        const content = readFileSync(new URL("../deploy/tenants/admin/" + file, import.meta.url));
        res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
        return res.end(content);
      }
      if (req.method !== "POST" || req.url !== "/manage") return send(404, {});
      if (req.headers.origin !== "http://" + host || !authorized(req.headers.authorization, token)
        || req.headers["content-type"] !== "application/json") return send(403, {});
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 2048) return send(413, {});
      }
      let body;
      try { body = JSON.parse(raw); } catch { return send(400, {}); }
      const { action, name, revision } = body ?? {};
      // Keep the read/check/write synchronous so two tabs cannot overwrite each other.
      let state = readAccounts(dir);
      if (action === "list") return send(200, overview(state, dir, compose));
      if (revision !== (state ? revisionOf(state) : null)) return send(409, { error: "配置已更新，请刷新后再试。" });
      let credential;
      if (action === "init" && !state) {
        try { state = initialState(body.domain); }
        catch { return send(400, { error: "请输入有效域名，例如 pi.test。" }); }
        saveAccounts(state, true, dir);
      } else if (!state) return send(400, { error: "请先初始化。" });
      else if (action === "apply") {
        try {
          compose(state, "check", { quiet: true, dir });
          compose(state, "apply", { quiet: true, dir });
        } catch {
          return send(503, { error: "应用失败。请检查 Docker、镜像和端口占用，并用 npm run tenants -- status 核对实际状态。配置已保留。" });
        }
      } else if (["add", "rotate", "enable", "disable"].includes(action) && typeof name === "string") {
        const current = state.users.find(user => user.name === name);
        if (action === "add" && current) return send(400, { error: "用户名已存在，停用的账号可直接恢复。" });
        if (action !== "add" && (!current || current.enabled === (action === "enable"))) {
          return send(400, { error: "账号状态不允许此操作。" });
        }
        try { changeAccount(state, action, name); }
        catch { return send(400, { error: "用户名需以小写字母开头，限 32 位，可含数字和短横线，不能以短横线结尾。" }); }
        saveAccounts(state, false, dir);
        if (action !== "disable") credential = { name, password: state.users.find(user => user.name === name).password };
      } else return send(400, {});
      send(200, { ...overview(state, dir, compose), credential });
    } catch { send(500, { error: "无法处理请求，请检查部署主机的账号配置和文件权限。" }); }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { server, url: "http://127.0.0.1:" + server.address().port + "/#" + token };
}
