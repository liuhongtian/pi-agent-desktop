import { createServer } from "node:http";
import { completion, json } from "./models.mjs";
import { ssoHandler } from "./sso.mjs";

export function enterpriseServer(options) {
  const auth = options.oidc && ssoHandler(options);
  return createServer(async (req,res) => {
    res.setHeader("Cache-Control","no-store");
    try {
      if (req.method !== "POST" || !options.key || req.headers["x-controller-key"] !== options.key) return json(res,403,{});
      if (req.url === "/v1/chat/completions") {
        if (!options.gateway) return json(res,404,{});
        return await completion(req,res,options);
      }
      if (!auth) return json(res,404,{});
      return await auth(req,res);
    } catch {
      if (res.headersSent) res.destroy();
      else json(res,502,{error:{message:"Enterprise service unavailable"}});
    }
  });
}
