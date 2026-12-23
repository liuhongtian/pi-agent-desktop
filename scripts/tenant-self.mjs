// The public listener exposes only two operations, never /manage or Docker output.
import { timingSafeEqual } from "node:crypto";
import { enterprise } from "./enterprise/config.mjs";
import { audit } from "./enterprise/ledger.mjs";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { changeAccount, publicAuthority, readAccounts, reconcile, revisionOf, runCompose, saveAccounts, stateDir } from "./tenants.mjs";

const assets = new Map([
  ["/", ["text/html", "../deploy/tenants/admin/self.html"]],
  ["/self.js", ["text/javascript", "../deploy/tenants/admin/self.js"]],
  ["/theme.css", ["text/css", "../app/native-theme.css"]],
]);

export async function startSelf({ port = 30884, bind = "127.0.0.1", dir = stateDir, compose = runCompose,
  limit = Number(process.env.PI_SELF_LIMIT ?? 10) } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid PI_SELF_LIMIT");
  let attempts = 0, reset = 0;
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (code, data = {}) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      const local = "127.0.0.1:" + server.address().port;
      const allowed = state => !enterprise.oidc && state?.selfService === true &&
        (req.headers.host === local || req.headers.host === "accounts." + publicAuthority(state));
      if (!allowed(readAccounts(dir))) return send(404);
      if (req.method === "GET" && assets.has(req.url)) {
        const [type, path] = assets.get(req.url);
        res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
        return res.end(readFileSync(new URL(path, import.meta.url)));
      }
      const register = req.url === "/api/register";
      if (req.method !== "POST" || (!register && req.url !== "/api/unregister")) return send(404);
      const origin = (req.headers.host === local ? "http://" : "https://") + req.headers.host;
      if ((req.headers.origin && req.headers.origin !== origin) || req.headers["content-type"] !== "application/json") return send(403);
      if (Date.now() >= reset) { reset = Date.now() + 60000; attempts = 0; }
      if (++attempts > 20) return send(429, { error: "请求过多，请稍后再试。" });
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 2048) return send(413);
      }
      let body;
      try { body = JSON.parse(raw); } catch { return send(400); }
      const { name, password, confirm } = body ?? {};
      // Recheck after reading the body. No await between the check and save.
      const state = readAccounts(dir);
      if (!allowed(state)) return send(404);
      if (readFileSync(join(dir, "applied"), "utf8") !== revisionOf(state)) return send(503, { error: "部署正在同步，请稍后再试。" });
      let result;
      if (register) {
        if (state.users.filter(u => u.selfRegistered).length >= limit) return send(409, { error: "注册名额已满。" });
        try { changeAccount(state, "add", name); }
        catch { return send(400, { error: "用户名无效或不可用。" }); }
        const account = state.users.at(-1);
        account.selfRegistered = true;
        result = { origin: "https://" + name + "." + publicAuthority(state), password: account.password };
      } else {
        const user = state.users.find(u => u.name === name);
        if (!user?.enabled || confirm !== name || typeof password !== "string" || !/^[a-f0-9]{64}$/.test(password) ||
          !timingSafeEqual(Buffer.from(password), Buffer.from(user.password))) return send(403, { error: "账号、密码或确认信息不正确。" });
        changeAccount(state, "delete", name);
        result = { deleted: name };
      }
      saveAccounts(state, false, dir);
      audit(dir, name, register ? "self.register" : "self.unregister", name);
      // Replacing Caddy can close the caller's connection. Acknowledge the
      // persisted change before starting Compose, and retry pending work on boot.
      // close also fires if the client disconnects before finish.
      res.once("close", () => {
        try { reconcile(readAccounts(dir), dir, compose); }
        catch { console.error("Self-service sync failed. Check admin status and retry apply."); }
      });
      send(202, result);
    } catch { send(503, { error: "服务暂不可用。" }); }
  });
  server.listen(port, bind);
  await once(server, "listening");
  return server;
}
