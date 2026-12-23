// Uses an ephemeral Compose project, no Docker socket, no real IdP or provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request } from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { changeAccount, composePlan, initialState } from "../scripts/tenants.mjs";
import { internalKey, validate } from "../scripts/enterprise/config.mjs";

const frp = process.argv.includes("--frp");
if (frp) process.env.PI_PUBLIC_HTTPS_PORT = "8443";
const state = frp ? initialState("pi.liuhongtian.com","external") : initialState("smoke.test");
changeAccount(state,"add","alice");
process.env.PI_ENTERPRISE_NETWORK = "test_enterprise";
const config = validate({
  oidc:{issuer:"https://id.test",clientId:"pi",subjects:{alice:"test"},deviceEndpoint:"https://id.test/device",
    tokenEndpoint:"https://id.test/token",jwksUri:"https://id.test/keys"},
  gateway:{endpoint:"https://model.test/chat",apiKey:"mock",monthlyTokens:100,
    models:[{id:"trial",contextWindow:100,maxTokens:10,input:1,output:2}]},
  skills:{demo:"---\nname: enterprise-demo\ndescription: Demo\n---\nExample"},
  mcpServers:{demo:{command:"echo"}},
});
const plan = composePlan(state,config);
plan.networks.enterprise = {};
const {gateway,caddy,"pi-alice":runtime} = plan.services;
gateway.image = process.env.PI_TEST_GATEWAY || "pi-tenant-gateway:local";
runtime.image = process.env.PI_TEST_RUNTIME || "pi-tenant-runtime:local";
if (caddy) caddy.ports = ["127.0.0.1::443"];
plan.services.admin = {
  image:process.env.PI_TEST_ADMIN || "pi-tenant-server-admin",networks:["enterprise"],read_only:true,tmpfs:["/tmp"],
  environment:{CONFIG:JSON.stringify(config),STATE:JSON.stringify(state),KEY:internalKey},
  command:["node","--input-type=module","-e",`
    import { enterpriseServer } from "./scripts/enterprise/server.mjs";
    import { generateKeyPair, SignJWT } from "./scripts/enterprise/node_modules/jose/dist/webapi/index.js";
    const {privateKey,publicKey} = await generateKeyPair("ES256");
    const config = JSON.parse(process.env.CONFIG);
    enterpriseServer({...config,accounts:()=>JSON.parse(process.env.STATE),dir:"/tmp",key:process.env.KEY,keys:publicKey,
      request:async (url,init)=>{
        if(url===config.gateway.endpoint && init.headers.Authorization==="Bearer mock")
          return Response.json({usage:{prompt_tokens:5,completion_tokens:3}});
        if(url===config.oidc.deviceEndpoint) return Response.json({device_code:"device",user_code:"code",
          verification_uri:"https://id.test/verify",expires_in:60,interval:1});
        const id_token = await new SignJWT({sub:"test"}).setProtectedHeader({alg:"ES256"}).setIssuedAt()
          .setIssuer(config.oidc.issuer).setAudience("pi").setExpirationTime("5m").sign(privateKey);
        return Response.json({id_token});
      }
    }).listen(30885);
  `],
};
function compose(...args) {
  return execFileSync("docker",["compose","-p",state.project,"-f","-",...args],{
    input:JSON.stringify(plan),encoding:"utf8",stdio:["pipe","pipe","inherit"],timeout:120000,
  }).trim();
}
const fixture = frp ? (await import("./tenant-frp.mjs")).attachFrp(plan) : null;
try {
  compose("up","-d","--pull","never");
  const port = compose("port",...(frp ? ["edge","8443"] : ["caddy","443"])).split(":").at(-1);
  const authority = state.domain + (frp ? ":8443" : "");
  function visit(path,method="GET",cookie="",user="alice") {
    const host = user + "." + authority;
    return new Promise((resolve,reject)=>{
      const req = request({hostname:"127.0.0.1",servername:user+"."+state.domain,port,path,method,rejectUnauthorized:frp,ca:fixture?.ca,
        headers:{host,origin:"https://"+host,cookie},timeout:10000},res=>{
        let text="";
        res.on("data",c=>text+=c);
        res.on("end",()=>resolve({status:res.statusCode,text,cookie:res.headers["set-cookie"]?.[0].split(";")[0]}));
      });
      req.on("error",reject).on("timeout",()=>req.destroy(new Error("Timeout"))).end();
    });
  }
  for (let i=0;i<40;i++) {
    if ((await visit("/api/web-auth").catch(()=>null))?.status===200) break;
    await sleep(500);
  }
  assert.equal((await visit("/")).status,303);
  if (frp) assert.equal((await visit("/","GET","","accounts")).text,"accounts."+authority);
  assert.match((await visit("/login")).text,/获取企业登录码/);
  assert.equal((await visit("/__sso/theme.css")).status,200);
  assert.equal((await visit("/api/web-auth","POST")).status,403);
  const start = await visit("/__sso/start","POST");
  assert.equal(start.status,200);
  await sleep(1200);
  const login = await visit("/__sso/poll","POST",start.cookie);
  assert.equal(login.status,200);
  assert.equal((await visit("/","GET",login.cookie)).status,200);
  assert.equal((await visit("/api/sessions","GET",login.cookie)).status,200);
  const test = compose("exec","-T","pi-alice","node","--input-type=module","-e",`
    import {readFileSync as read} from "node:fs";
    const dir = process.env.PI_CODING_AGENT_DIR;
    const p = JSON.parse(read(dir+"/models.json")).providers.enterprise;
    read(dir+"/skills/enterprise-demo/SKILL.md");
    if (!JSON.parse(read(dir+"/mcp.json")).mcpServers["enterprise-demo"]) throw Error("Missing MCP");
    for (let i=0;i<2;i++) {
      const r=await fetch(p.baseUrl+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+p.apiKey},
        body:JSON.stringify({model:"trial",messages:[]})});
      console.log(r.status);
    }
  `);
  assert.deepEqual(test.split(/\s+/),["200","429"]);
  assert.equal((await visit("/api/web-auth","DELETE",login.cookie)).status,200);
  assert.equal((await visit("/api/sessions","GET",login.cookie)).status,401);
  console.log("Enterprise Compose flow passed");
} finally {
  try { compose("down","--volumes"); } finally { fixture?.cleanup(); }
}
