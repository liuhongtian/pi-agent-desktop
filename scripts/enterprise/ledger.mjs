import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

function run(dir, callback) {
  const db = new DatabaseSync(join(dir,"enterprise.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS events (at TEXT, actor TEXT, action TEXT, target TEXT);
      CREATE TABLE IF NOT EXISTS calls (month TEXT, user TEXT, model TEXT, held INTEGER, input INTEGER, output INTEGER, usd REAL);
      CREATE INDEX IF NOT EXISTS by_user ON calls(month,user);
      BEGIN IMMEDIATE`);
    const result = callback(db);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}
function log(db,actor,action,target) {
  db.prepare("INSERT INTO events VALUES(?,?,?,?)").run(new Date().toISOString(),actor,action,target);
}
export function audit(dir,actor,action,target = "") {
  run(dir, db => log(db,actor,action,target));
}
const currentMonth = () => new Date().toISOString().slice(0,7);
const limit = (gateway,user) => Object.hasOwn(gateway.quotas ?? {},user) ? gateway.quotas[user] : gateway.monthlyTokens;
export function reserve(dir,gateway,user,model) {
  return run(dir, db => {
    const month = currentMonth();
    const { total } = db.prepare("SELECT coalesce(sum(held+input+output),0) AS total FROM calls WHERE month=? AND user=?").get(month,user);
    if (total + model.contextWindow > limit(gateway,user)) {
      log(db,user,"quota.denied",model.id);
      return null;
    }
    const row = db.prepare("INSERT INTO calls VALUES(?,?,?,?,0,0,0)").run(month,user,model.id,model.contextWindow);
    log(db,user,"model.start",model.id);
    return row.lastInsertRowid;
  });
}
export function settle(dir,id,user,model,usage,rejected) {
  run(dir,db => {
    const input = usage?.prompt_tokens, output = usage?.completion_tokens;
    const valid = [input,output].every(n => Number.isSafeInteger(n) && n >= 0) && input + output > 0;
    if (valid) {
      db.prepare("UPDATE calls SET held=0,input=?,output=?,usd=? WHERE rowid=?")
        .run(input,output,(input * model.input + output * model.output)/1e6,id);
    } else if (rejected) db.prepare("DELETE FROM calls WHERE rowid=?").run(id);
    log(db,user,valid ? "model.complete" : rejected ? "model.rejected" : "model.unconfirmed",model.id);
  });
}
export function report(dir,config,users) {
  return run(dir,db => {
    const month = currentMonth();
    const usage = db.prepare(`SELECT user, sum(input) input,sum(output) output,sum(held) held,sum(usd) usd
      FROM calls WHERE month=? GROUP BY user`).all(month);
    for (const { name } of users) if (!usage.some(row => row.user === name)) usage.push({ user:name,input:0,output:0,held:0,usd:0 });
    if (config.gateway) for (const row of usage) row.limit = limit(config.gateway,row.user);
    return { month, usage, events: db.prepare("SELECT * FROM events ORDER BY rowid DESC LIMIT 100").all(),
      sso: !!config.oidc, models: config.gateway?.models.map(m => m.id) ?? [],
      skills: Object.keys(config.skills ?? {}), mcp: Object.keys(config.mcpServers ?? {}) };
  });
}
