import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isValidWebSessionToken } from "../../lib/web-auth.ts";
import { changeAccount, composePlan, initialState } from "../tenants.mjs";
import { applyProfile } from "../../bin/tenant-profile.mjs";
import { validate, modelToken } from "./config.mjs";
import { enterpriseServer } from "./server.mjs";
import { report } from "./ledger.mjs";

const gateway = {endpoint:"https://example.org/v1/chat/completions",apiKey:"upstream-secret",monthlyTokens:101,
  models:[{id:"trial",input:1,output:2,contextWindow:100,maxTokens:10}]};
const oidc = {clientId:"pi",issuer:"https://id.test",tokenEndpoint:"https://id.test/token",deviceEndpoint:"https://id.test/device",
  jwksUri:"https://id.test/keys",subjects:{alice:"user1",bob:"user2"}};
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),"pi-enterprise-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const state = initialState("pi.test");
  for (const name of ["alice","bob"]) changeAccount(state,"add",name);
  return {dir,state};
}
async function serve(t,options) {
  const server = enterpriseServer({...options,key:"controller"});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  return (path,headers={},body) => fetch("http://127.0.0.1:"+server.address().port+path,{
    method:"POST",headers:{"x-controller-key":"controller",...headers},body:JSON.stringify(body),
  });
}
test("private profile is recognized by Pi and withdrawals preserve personal entries",async t => {
  const {dir,state} = setup(t);
  const old = process.env.PI_ENTERPRISE_NETWORK;
  process.env.PI_ENTERPRISE_NETWORK = "test_enterprise";
  t.after(() => { if (old === undefined) delete process.env.PI_ENTERPRISE_NETWORK; else process.env.PI_ENTERPRISE_NETWORK = old; });
  const config = validate({gateway,oidc,skills:{demo:"demo"},mcpServers:{docs:{command:"docs"}}});
  const plan = composePlan(state,config);
  assert.deepEqual(plan.services["pi-alice"].networks,["pi-alice"]);
  assert.ok(!JSON.stringify(plan).includes(gateway.apiKey));
  const profile = plan.services["pi-alice"].environment.PI_SHARED_PROFILE;
  const mcp = join(dir,"mcp.json");
  writeFileSync(mcp,JSON.stringify({mcpServers:{mine:{command:"personal"}}}));
  applyProfile(dir,profile);
  applyProfile(dir,profile);
  assert.equal(JSON.parse(readFileSync(mcp)).mcpServers["enterprise-docs"].command,"docs");
  const modelsPath = join(dir,"models.json");
  const runtime = await ModelRuntime.create({modelsPath,authPath:join(dir,"auth.json"),allowModelNetwork:false});
  assert.equal((await runtime.getAvailable()).find(m=>m.provider==="enterprise")?.id,"trial");
  assert.equal((await runtime.getAuth("enterprise")).auth.apiKey,modelToken(state.users[0].password));
  applyProfile(dir);
  assert.deepEqual(JSON.parse(readFileSync(mcp)),{mcpServers:{mine:{command:"personal"}}});
  assert.ok(!existsSync(join(dir,"skills","enterprise-demo","SKILL.md")));
  assert.deepEqual(JSON.parse(readFileSync(modelsPath)).providers,{});
  assert.throws(()=>validate({oidc:{...oidc,subjects:{alice:"same",bob:"same"}}}));
  assert.throws(()=>validate({gateway:{...gateway,endpoint:"http://insecure"}}));
});

test("server reservations block parallel spending; stream usage and missing usage survive reload",async t => {
  const {dir,state} = setup(t);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const post = await serve(t,{dir,accounts:()=>state,gateway,request:async (url,options)=>{
    assert.equal(url,gateway.endpoint);
    assert.equal(options.headers.Authorization,"Bearer upstream-secret");
    if (!JSON.parse(options.body).stream) return Response.json({choices:[]});
    assert.equal(JSON.parse(options.body).stream_options.include_usage,true);
    started.resolve();
    await pending.promise;
    return new Response('data: {"usage":{"prompt_tokens":6,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  }});
  const call = (u,stream=true,model="trial") => post("/v1/chat/completions",{authorization:"Bearer "+modelToken(u.password)},
    {messages:[{role:"user",content:"confidential"}],model,stream});
  const [alice,bob] = state.users;
  assert.equal((await call(alice,true,"unknown")).status,403);
  const first = call(alice);
  await started.promise;
  assert.equal((await call(alice)).status,429);
  assert.equal((await call(bob,false)).status,200);
  pending.resolve();
  assert.match(await (await first).text(),/DONE/);
  const result = report(dir,{gateway},state.users);
  assert.equal(result.usage.find(r=>r.user==="alice").usd,0.00001);
  assert.equal(result.usage.find(r=>r.user==="bob").held,100);
  assert.doesNotMatch(JSON.stringify(result),/confidential|upstream-secret/);
  changeAccount(state,"disable","alice");
  assert.equal((await call(alice)).status,401);
});

test("signed device flow binds issuer, subject, workspace and account generation",async t => {
  const {dir,state} = setup(t);
  const {privateKey,publicKey} = await generateKeyPair("ES256");
  const post = await serve(t,{dir,accounts:()=>state,oidc,keys:publicKey,request:async url=>{
    if (url === oidc.deviceEndpoint) return Response.json({verification_uri:"https://id.test/login",user_code:"CODE",device_code:"private",interval:1,expires_in:60});
    const id_token = await new SignJWT({sub:"user1"}).setProtectedHeader({alg:"ES256"}).setIssuedAt()
      .setIssuer(oidc.issuer).setAudience("pi").setExpirationTime("5m").sign(privateKey);
    return Response.json({id_token});
  }});
  const cookie = res => res.headers.get("set-cookie").split(";")[0].split("=")[1];
  const auth = (name,path,token="") => post(path,{"x-workspace":name+".pi.test","x-session":token});
  assert.equal((await post("/check",{"x-controller-key":"bad"})).status,403);
  const a = cookie(await auth("alice","/start")), b = cookie(await auth("bob","/start"));
  assert.equal((await auth("bob","/poll",a)).status,401);
  await new Promise(resolve=>setTimeout(resolve,1050));
  assert.equal((await auth("bob","/poll",b)).status,403);
  const token = cookie(await auth("alice","/poll",a));
  assert.notEqual(token,a);
  const check = await auth("alice","/check",token);
  assert.ok(isValidWebSessionToken(check.headers.get("x-credential"),state.users[0].password));
  assert.equal((await auth("bob","/check",token)).status,401);
  changeAccount(state,"rotate","alice");
  assert.equal((await auth("alice","/check",token)).status,401);
});
