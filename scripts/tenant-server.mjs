import { writeFileSync } from "node:fs";
import { enterprise, internalKey } from "./enterprise/config.mjs";
import { enterpriseServer } from "./enterprise/server.mjs";
import { startAdmin } from "./tenant-admin.mjs";
import { startSelf } from "./tenant-self.mjs";
import { initialState, readAccounts, reconcile, runCompose, saveAccounts, stateDir } from "./tenants.mjs";

if (!readAccounts()) saveAccounts(initialState(process.env.PI_DOMAIN, process.env.PI_HTTPS), true);
if (process.env.PI_PUBLIC_HTTPS_PORT && readAccounts().domain !== process.env.PI_DOMAIN) {
  throw new Error("Stored tenant domain differs from PI_DOMAIN. Migrate the existing deployment before enabling FRP.");
}
const bind = "0.0.0.0";
if (enterprise.gateway || enterprise.oidc) {
  enterpriseServer({ ...enterprise, dir:stateDir, accounts:readAccounts, key:internalKey }).listen(30885, bind);
}
const { server, url } = await startAdmin({ bind });
writeFileSync("/tmp/admin-url", url + "\n", { mode: 0o600 });
const self = await startSelf({ bind });
console.log("Pi admin ready. Retrieve the private link with: docker compose exec admin cat /tmp/admin-url");
function shutdown() {
  server.close();
  self.close();
  runCompose(readAccounts(), "down", { quiet: true });
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
try { reconcile(readAccounts(), stateDir); }
catch { console.error("Initial sync failed. Check ports and images, then retry in the management page."); }
