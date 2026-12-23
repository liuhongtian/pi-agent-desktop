import { once } from "node:events";
import { modelToken } from "./config.mjs";
import { audit, reserve, settle } from "./ledger.mjs";

export function json(res,status,data) {
  res.writeHead(status,{"Content-Type":"application/json"});
  res.end(JSON.stringify(data));
}
export async function completion(req,res,{dir,accounts,gateway,request = fetch}) {
  const fail = (status,message) => json(res,status,{error:{message}});
  const identify = () => accounts().users.find(u => u.enabled && req.headers.authorization === "Bearer " + modelToken(u.password));
  if (!identify()) return fail(401,"Invalid gateway credential");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 16*1024*1024) return fail(413,"Request too large");
    chunks.push(chunk);
  }
  const user = identify()?.name;
  if (!user) return fail(401,"Account revoked");
  let body;
  try { body = JSON.parse(Buffer.concat(chunks)); } catch { return fail(400,"Expected JSON"); }
  const model = gateway.models.find(m => m.id === body?.model);
  if (!model) {
    audit(dir,user,"model.denied");
    return fail(403,"Model unavailable");
  }
  if (!Array.isArray(body.messages) || (body.stream !== undefined && typeof body.stream !== "boolean") ||
    (body.n !== undefined && body.n !== 1)) return fail(400,"Invalid completion");
  // Only forward supported OpenAI fields. In particular, never accept routing,
  // provider credentials or cost/usage metadata from a client.
  const payload = { model:model.id, messages:body.messages, stream:!!body.stream };
  for (const key of ["temperature","top_p","tools","tool_choice","parallel_tool_calls","stop","response_format","reasoning_effort"]) {
    if (Object.hasOwn(body,key)) payload[key] = body[key];
  }
  const max = body.max_completion_tokens ?? body.max_tokens ?? model.maxTokens;
  if (!Number.isSafeInteger(max) || max <= 0 || max > model.maxTokens) return fail(400,"Invalid output limit");
  payload[body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens"] = max;
  if (payload.stream) payload.stream_options = {include_usage:true};
  const id = reserve(dir,gateway,user,model);
  if (id === null) return fail(429,"Monthly quota cannot cover one context window");
  let usage, rejected = false;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    const upstream = await request(gateway.endpoint,{
      method:"POST",redirect:"error",headers:{Authorization:"Bearer " + gateway.apiKey,"Content-Type":"application/json"},
      body:JSON.stringify(payload),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(900000)]),
    });
    if (!upstream.ok) {
      rejected = upstream.status >= 400 && upstream.status < 500;
      await upstream.body?.cancel();
      return fail(rejected ? upstream.status : 502,"Model request failed");
    }
    if (!payload.stream) {
      const result = await upstream.json();
      usage = result.usage;
      return json(res,200,result);
    }
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store"});
    let pending = "";
    for await (const chunk of upstream.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop();
      if (pending.length > 8*1024*1024) throw new Error("Invalid SSE");
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const value = line.slice(5).trim();
        if (value && value !== "[DONE]") usage = JSON.parse(value).usage ?? usage;
      }
      if (!res.write(chunk)) await once(res,"drain",{signal:controller.signal});
    }
    res.end();
  } finally { settle(dir,id,user,model,usage,rejected); }
}
