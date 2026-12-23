// Keep the local Pi controller on 30883. The browser uses a separate origin
// and a short-lived capability. The real admin token stays in this process.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { createInterface } from "node:readline";
import { once } from "node:events";

const loopback = "127.0.0.1";
const remote = loopback + ":30883";
const browser = loopback + ":40883";
const origin = "http://" + browser;
const token = randomBytes(32).toString("hex");
const check = process.argv.includes("--check");
let ssh, credential;
const server = createServer((req, res) => {
  const h = req.headers;
  const manage = req.method === "POST" && req.url === "/manage";
  const asset = req.method === "GET" && ["/", "/admin.js", "/theme.css"].includes(req.url);
  if (!credential || h.host !== browser || (h.origin && h.origin !== origin) ||
      (!asset && !manage) || (manage && (h.origin !== origin || h["content-type"] !== "application/json" ||
      h.authorization !== "Bearer " + token))) {
    res.writeHead(403).end();
    return;
  }
  const headers = { host: remote };
  if (manage) Object.assign(headers, {
    origin: "http://" + remote, authorization: "Bearer " + credential, "content-type": "application/json",
  });
  const upstream = request({ host: loopback, port: 39883, path: req.url, method: req.method, headers, agent: false }, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});

function close() {
  credential = undefined;
  server.close();
  server.closeAllConnections();
  if (ssh && ssh.exitCode === null && !ssh.killed) ssh.kill();
}
process.once("SIGINT", close);
process.once("SIGTERM", close);
try {
  server.listen(40883, loopback);
  await once(server, "listening");
  ssh = spawn("ssh", ["-T", "-p", "22", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
    "-L", "127.0.0.1:39883:127.0.0.1:30883", "liuhongtian@10.235.1.249",
    "cd /opt/pi-tenants/deploy/tenants && docker compose exec -T admin cat /tmp/admin-url && cat >/dev/null"],
    { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  ssh.once("exit", close);
  const lines = createInterface({ input: ssh.stdout });
  const line = await Promise.race([
    once(lines, "line").then(([value]) => value),
    once(ssh, "exit").then(() => null),
  ]);
  credential = /^http:\/\/127\.0\.0\.1:30883\/#([a-f0-9]{64})$/.exec(line)?.[1];
  if (!credential) throw new Error("无法获取管理链接，请检查 SSH、39883 端口和远程管理服务。");
  const headers = { origin, authorization: "Bearer " + token, "content-type": "application/json" };
  const list = async (extra = {}) => fetch(origin + "/manage", {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ action: "list" }),
    signal: AbortSignal.timeout(20000),
  });
  const response = await list();
  if (!response.ok || (await response.json()).authority !== "pi.liuhongtian.com:8443") {
    throw new Error("远程管理服务验证失败。");
  }
  if (check) {
    if (!(await fetch(origin)).ok || (await list({origin:"https://example.org"})).status !== 403 ||
        (await list({authorization:"Bearer invalid"})).status !== 403) throw new Error("管理入口检查失败。");
    console.log("远端管理页与用户列表可用，错误来源和错误令牌均已拒绝。");
    close();
  } else {
    console.log("远程用户管理 · pi.liuhongtian.com:8443（请勿分享链接，按 Ctrl+C 关闭）");
    console.log(origin + "/#" + token);
  }
} catch (error) {
  close();
  console.error(error.message);
  process.exitCode = 1;
}
