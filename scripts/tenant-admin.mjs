import { randomBytes, timingSafeEqual } from "node:crypto";
import { enterprise } from "./enterprise/config.mjs";
import { audit, report } from "./enterprise/ledger.mjs";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { changeAccount, initialState, publicAuthority, readAccounts, revisionOf, runCompose, saveAccounts, stateDir, reconcile } from "./tenants.mjs";

function overview(state, dir, compose) {
  if (!state) return { initialized: false, revision: null };
  const revision = revisionOf(state);
  const authority = publicAuthority(state);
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
    initialized: true, revision, domain: state.domain, authority, https: state.https ?? "external",
    selfService: !enterprise.oidc && state.selfService === true,
    enterprise: report(dir,enterprise,state.users),
    portal: process.env.PI_PUBLIC_HTTPS_PORT || (process.env.PI_CONTROL_NETWORK && state.https !== "external")
      ? "https://accounts." + authority : "http://127.0.0.1:30884",
    pending: applied !== revision, available,
    gateway: containers.get("gateway") ?? null, caddy: containers.get("caddy") ?? null,
    users: state.users.map(({ name, enabled }) => ({
      name, enabled, origin: "https://" + name + "." + authority,
      runtime: containers.get("pi-" + name) ?? null,
    })),
  };
}

function authorized(header, token) {
  const actual = Buffer.from(header ?? "");
  const expected = Buffer.from("Bearer " + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Only publish the management listener to host loopback.
export async function startAdmin({ port = 30883, bind = "127.0.0.1", dir = stateDir, compose = runCompose } = {}) {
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
      else if (action === "selfService" && typeof body.enabled === "boolean") {
        if (enterprise.oidc) return send(403, { error: "企业登录由管理员分配账号。" });
        if (body.enabled && (state.users.some(u => u.name === "accounts") || state.retired?.includes("accounts"))) {
          return send(409, { error: "accounts 子域名已被占用，无法启用自助服务。" });
        }
        state.selfService = body.enabled;
        saveAccounts(state, false, dir);
      } else if (["add", "rotate", "enable", "disable", "delete"].includes(action) && typeof name === "string") {
        const current = state.users.find(user => user.name === name);
        if (action === "add" && current) return send(400, { error: "用户名已存在，停用的账号可直接恢复。" });
        if (action === "add" && (name === "accounts" || state.retired?.includes(name))) return send(400, { error: "该用户名已保留，不能使用。" });
        if (action === "delete" && body.confirm !== name) return send(400, { error: "请输入用户名确认删除。" });
        if (action !== "add" && (!current || (action !== "delete" && current.enabled === (action === "enable")))) {
          return send(400, { error: "账号状态不允许此操作。" });
        }
        try { changeAccount(state, action, name); }
        catch { return send(400, { error: "用户名需以小写字母开头，限 32 位，可含数字和短横线，不能以短横线结尾。" }); }
        saveAccounts(state, false, dir);
        if (action !== "disable" && action !== "delete") credential = { name, password: state.users.find(user => user.name === name).password };
      } else if (action !== "apply") return send(400, {});
      audit(dir,"admin",action === "selfService" ? "selfService." + body.enabled : action,
        ["add","rotate","enable","disable","delete"].includes(action) ? name : "");
      try { reconcile(state, dir, compose); }
      catch {
        audit(dir,"system","sync.failed");
        return send(503, { error: "配置已保存，但容器同步失败，旧容器可能仍在运行。请刷新后检查 Docker、镜像与端口，重新应用配置。如未取得新密码，请重置密码。" });
      }
      send(200, { ...overview(state, dir, compose), credential: enterprise.oidc ? undefined : credential });
    } catch { send(500, { error: "无法处理请求，请检查部署主机的账号配置和文件权限。" }); }
  });
  server.listen(port, bind);
  await once(server, "listening");
  return { server, url: "http://127.0.0.1:" + server.address().port + "/#" + token };
}
