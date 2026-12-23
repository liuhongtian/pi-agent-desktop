// Optional fixture for tenant-enterprise.mjs --frp. No public DNS or real keys.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export function attachFrp(plan) {
  const dir = mkdtempSync(join(tmpdir(),"pi-frp-"));
  const cleanup = () => rmSync(dir,{recursive:true,force:true});
  try {
    const openssl = process.env.OPENSSL || (process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl");
    const pem = join(dir,"fullchain.pem"), key = join(dir,"privkey.pem");
    execFileSync(openssl,["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=frps",
      "-addext","subjectAltName=DNS:frps,DNS:*.pi.liuhongtian.com","-keyout",key,"-out",pem],{stdio:"pipe"});
    const token = randomBytes(24).toString("hex");
    const env = { ...process.env, FRP_SERVER_ADDR:"frps", FRP_SERVER_PORT:"7000", FRP_TLS_NAME:"frps",
      FRP_TOKEN:token, PI_STCP_KEY:randomBytes(24).toString("hex"), FRP_PRIVATE_CA:"1", PI_FRP_HTTPS_PORT:"8443" };
    const root = resolve("deploy/tenants/frp").replaceAll("\\","/");
    const empty = join(dir,"empty.env");
    writeFileSync(empty,"");
    function config(...files) {
      return JSON.parse(execFileSync("docker", ["compose","--env-file",empty,...files.flatMap(f=>["-f","deploy/tenants/"+f]),
        "config","--format","json"],{env,encoding:"utf8"})).services;
    }
    const {edge,visitor} = config("frp/compose.yaml");
    const {frpc} = config("compose.yaml","compose.frp.yaml");
    const path = dir.replaceAll("\\","/");
    const ca = path + "/fullchain.pem:/etc/frp/trust/frps-ca.crt:ro";
    edge.ports = ["127.0.0.1::8443"];
    edge.networks = ["tunnel"];
    edge.volumes = [root+"/nginx.conf:/etc/nginx/conf.d/default.conf:ro",path+":/etc/nginx/pi:ro"];
    visitor.volumes = [root+"/visitor.toml:/etc/frp/client.toml:ro",ca];
    // Emulate the private host with an isolated bridge rather than host networking.
    const provider = readFileSync(join(root,"provider.toml"),"utf8")
      .replace("127.0.0.1","gateway").replace("30880","8080").replace("127.0.0.1","admin");
    writeFileSync(join(dir,"provider.toml"),provider);
    frpc.volumes = [path+"/provider.toml:/etc/frp/client.toml:ro",ca];
    delete frpc.network_mode;
    frpc.networks = ["ingress","tunnel"];
    frpc.depends_on = { frps:{condition:"service_started"} };
    visitor.depends_on.frps = {condition:"service_started"};
    plan.networks.tunnel = {};
    writeFileSync(join(dir,"frps.toml"),`bindPort = 7000
auth.token = "${token}"
transport.tls.force = true
transport.tls.certFile = "/test/fullchain.pem"
transport.tls.keyFile = "/test/privkey.pem"`);
    const frps = {image:"ghcr.io/fatedier/frps:v0.72.1",command:["-c","/test/frps.toml"],networks:["tunnel"],volumes:[path+":/test:ro"]};
    Object.assign(plan.services,{frps,frpc,visitor,edge});
    const {gateway,admin} = plan.services;
    delete gateway.ports;
    gateway.networks = Object.fromEntries(gateway.networks.map(n=>[n,n==="ingress"?{interface_name:"ingress0"}:{}]));
    gateway.environment.PI_INGRESS_INTERFACE="ingress0";
    admin.environment.PI_PUBLIC_HTTPS_PORT="8443";
    admin.networks.push("ingress");
    admin.command[3] += `
      const { createServer } = await import("node:http");
      createServer((req,res)=>res.end(req.headers.host)).listen(30884);
    `;
    return {cleanup,ca:readFileSync(pem)};
  } catch (error) { cleanup(); throw error; }
}
