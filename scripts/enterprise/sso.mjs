import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { https } from "./config.mjs";
import { audit } from "./ledger.mjs";
import { json } from "./models.mjs";
import { createWebSessionToken } from "../../lib/web-auth.ts";
import { publicAuthority } from "../tenants.mjs";

const login = nonce => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pi · 企业登录</title><link rel="stylesheet" href="/__sso/theme.css">
<body class="tenant-admin"><header><div><b>π</b><strong>Pi Agent</strong><span>远程工作区</span></div></header>
<main class="ta-self"><h1>企业登录</h1><form class="ta-list">
<h2>使用企业账号访问工作区</h2>
<p role="status">获取一次性登录码后，在系统浏览器中完成授权。请勿向他人转发登录码。</p>
<pre></pre><button class="primary" type="button">获取企业登录码</button></form></main>
<script nonce="${nonce}">
const button=document.querySelector("button"), statusText=document.querySelector("p"), info=document.querySelector("pre");
button.onclick=async()=>{
  button.disabled=true;
  info.textContent="";
  statusText.textContent="正在获取登录码…";
  try {
    const start=await fetch("/__sso/start",{method:"POST"});
    if(!start.ok) throw Error();
    const data=await start.json();
    statusText.textContent="请在系统浏览器中打开以下地址，输入登录码。授权后此页面会自动继续。";
    info.textContent=data.url+"\\n\\n"+data.code;
    let delay=data.interval;
    for(;;){
      await new Promise(resolve=>setTimeout(resolve,delay*1000));
      const poll=await fetch("/__sso/poll",{method:"POST"});
      if(poll.status===200){location.replace("/");return}
      if(poll.status!==202) throw Error();
      delay=(await poll.json()).interval;
    }
  } catch {statusText.textContent="登录失败或已过期，请核对企业账号后重试。";info.textContent="";button.disabled=false}
};
</script></body></html>`;
const random = () => randomBytes(32).toString("hex");
const cookie = (token,ttl) => "__Host-pi_sso=" + token + "; Path=/; Max-Age=" + ttl + "; Secure; HttpOnly; SameSite=Lax";
export function ssoHandler({dir,accounts,oidc,request = fetch,keys = createRemoteJWKSet(new URL(oidc.jwksUri))}) {
  const sessions = new Map(), attempts = new Map();
  const post = async (url,fields) => {
    const body = new URLSearchParams({client_id:oidc.clientId,...fields});
    if (oidc.clientSecret) body.set("client_secret",oidc.clientSecret);
    const response = await request(url,{method:"POST",body,redirect:"error",signal:AbortSignal.timeout(10000)});
    const result = await response.json();
    if (!response.ok && !result.error) throw new Error("OIDC unavailable");
    return result;
  };
  return async (req,res) => {
    const host = req.headers["x-workspace"];
    const state = accounts();
    const user = state.users.find(u => u.enabled && u.name + "." + publicAuthority(state) === host);
    if (!user) return json(res,403,{});
    const {name,password} = user;
    const token = req.headers["x-session"];
    const now = Date.now();
    for (const [id,s] of sessions) if (s.expires <= now) sessions.delete(id);
    const session = sessions.get(token);
    const valid = session?.host === host && session.password === password;
    const authenticated = valid && session.active === true;
    if (req.url === "/status") return json(res,200,{enabled:true,authenticated,sso:true});
    if (req.url === "/logout") {
      if (valid) { sessions.delete(token); audit(dir,name,"sso.logout"); }
      res.setHeader("Set-Cookie",cookie("",0));
      return json(res,200,{enabled:true,authenticated:false});
    }
    if (req.url === "/check") {
      if (!authenticated) return json(res,401,{});
      res.writeHead(204,{"X-Credential":createWebSessionToken(password)});
      return res.end();
    }
    if (req.url === "/theme.css") {
      res.writeHead(200,{"Content-Type":"text/css; charset=utf-8"});
      return res.end(readFileSync(new URL("../../app/native-theme.css",import.meta.url)));
    }
    if (req.url === "/login") {
      if (authenticated) { res.writeHead(303,{Location:"/"}); return res.end(); }
      const nonce = random();
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8",
        "Content-Security-Policy":"default-src 'none'; style-src 'self'; script-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"});
      return res.end(login(nonce));
    }
    if (!Object.hasOwn(oidc.subjects,name)) return json(res,403,{});
    if (req.url === "/start") {
      if (now < (attempts.get(host) ?? 0) || sessions.size >= 4096) return json(res,429,{});
      attempts.set(host,now+5000);
      const result = await post(oidc.deviceEndpoint,{scope:"openid"});
      if (!result.device_code || !result.user_code || !Number.isSafeInteger(result.expires_in)) return json(res,502,{});
      const url = https(result.verification_uri);
      const id = random(), ttl = Math.min(900,result.expires_in);
      const interval = Number.isSafeInteger(result.interval) ? Math.max(1,result.interval) : 5;
      sessions.set(id,{host,password,expires:now+ttl*1000,code:result.device_code,interval,next:now+interval*1000});
      res.setHeader("Set-Cookie",cookie(id,ttl));
      audit(dir,name,"sso.start");
      return json(res,200,{url,code:result.user_code,interval});
    }
    if (req.url !== "/poll" || !valid || authenticated) return json(res,401,{});
    if (session.busy || now < session.next) return json(res,202,{interval:session.interval});
    session.busy = true;
    try {
      const result = await post(oidc.tokenEndpoint,{grant_type:"urn:ietf:params:oauth:grant-type:device_code",device_code:session.code});
      if (["authorization_pending","slow_down"].includes(result.error)) {
        if (result.error === "slow_down") session.interval += 5;
        session.next = Date.now() + session.interval*1000;
        session.busy = false;
        return json(res,202,{interval:session.interval});
      }
      const {payload} = await jwtVerify(result.id_token,keys,{
        algorithms:["RS256","ES256"],issuer:oidc.issuer,audience:oidc.clientId,requiredClaims:["exp","iat","sub"],
      });
      if (payload.sub !== oidc.subjects[name] || (payload.azp !== undefined && payload.azp !== oidc.clientId) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp) || payload.iat > Date.now()/1000+60 ||
        sessions.get(token) !== session || session.expires <= Date.now()) throw new Error("Identity mismatch");
      sessions.delete(token);
      const id = random(), ttl = Math.min(28800,payload.exp-Math.ceil(Date.now()/1000));
      if (ttl <= 0) throw new Error("Expired");
      sessions.set(id,{host,password,active:true,expires:Date.now()+ttl*1000});
      audit(dir,name,"sso.login");
      res.setHeader("Set-Cookie",cookie(id,ttl));
      return json(res,200,{});
    } catch {
      sessions.delete(token);
      audit(dir,name,"sso.denied");
      return json(res,403,{});
    }
  };
}
