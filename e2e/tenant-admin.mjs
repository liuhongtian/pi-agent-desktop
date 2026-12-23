import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { startAdmin } from "../scripts/tenant-admin.mjs";
import { startSelf } from "../scripts/tenant-self.mjs";
import { composePlan, revisionOf, runCompose } from "../scripts/tenants.mjs";

const live = process.argv.includes("--docker");
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
mkdirSync("test-results", { recursive: true });
try {
  for (const width of [1280, 360]) {
    const dir = mkdtempSync(join(tmpdir(), "pi-admin-ui-"));
    let deployed;
    function docker(state, ...args) {
      const plan = composePlan(state);
      if (plan.services.caddy) plan.services.caddy.ports = ["127.0.0.1::80", "127.0.0.1::443"];
      return execFileSync("docker", ["compose", "-p", state.project, "-f", "-", ...args], {
        input: JSON.stringify(plan), encoding: "utf8",
      });
    }
    function compose(state, action) {
      if (action === "check" && live) docker(state, "config", "--quiet");
      if (action === "apply") {
        deployed = state;
        if (live) docker(state, "up", "-d", "--pull", "never", "--remove-orphans");
        writeFileSync(join(dir, "applied"), revisionOf(state));
      }
      if (live) return deployed ? runCompose(state, "status", { quiet: true, dir }) : "";
      return JSON.stringify(["gateway", "caddy", ...(deployed?.users ?? []).filter(u => u.enabled).map(u => "pi-" + u.name)]
        .map(Service => ({ Service, State: "running" })));
    }
    const { url, server } = await startAdmin({ dir, port: 0, compose });
    const self = await startSelf({ dir, port: 0, compose });
    try {
      const page = await browser.newPage({ viewport: { width, height: 790 }, colorScheme: width > 600 ? "light" : "dark" });
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      page.setDefaultTimeout(live ? 60000 : 5000);
      const click = (name, scope = page) => scope.getByRole("button", { name, exact: true }).click();
      const dialog = page.getByRole("dialog");
      const confirm = async name => {
        await click(name, dialog);
        await dialog.waitFor({ state: "hidden" });
      };
      await page.goto(url);
      await click("初始化");
      for (const name of ["alice", "bob"]) {
        await click("＋ 新增用户");
        await page.getByLabel("用户名", { exact: true }).fill(name);
        await click("新增用户", dialog);
        await click("显示");
        assert.match(await page.locator("#password").inputValue(), /^[a-f0-9]{64}$/);
        await click("完成");
        await page.waitForFunction(() => document.getElementById("password").value === "");
      }
      assert.ok(!page.url().includes("#"));
      await page.locator(".ta-report summary").click();
      assert.match(await page.locator("#usage").innerText(), /alice/);
      assert.match(await page.locator("#events").innerText(), /bob/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.locator(".ta-report summary").click();
      await click("启用自助服务");
      await confirm("启用自助服务");
      const portal = await browser.newPage({ viewport: { width, height: 790 } });
      await portal.goto("http://127.0.0.1:" + self.address().port);
      await portal.locator("#name").fill("charlie");
      await click("创建工作区", portal);
      await portal.locator("#key").waitFor();
      const password = await portal.locator("#key").inputValue();
      assert.match(password, /^[a-f0-9]{64}$/);
      await click("已保存，隐藏登录信息", portal);
      assert.equal(await portal.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await portal.locator("#user").fill("charlie");
      await portal.locator("#password").fill(password);
      await portal.locator("#confirm").fill("charlie");
      await click("永久注销账号", portal);
      await portal.getByText(/账号已注销/).waitFor();
      await portal.close();
      await page.reload();
      await click("停用自助服务");
      await confirm("停用自助服务");
      const alice = page.locator("#rows .ta-row").filter({ hasText: "alice" });
      await click("重置密码", alice);
      await click("重置密码", dialog);
      await click("完成");
      await click("停用", alice);
      await confirm("停用");
      await page.reload();
      await alice.waitFor();
      assert.ok((await alice.innerText()).includes("已停用"));
      assert.ok((await alice.innerText()).includes("未运行"));
      assert.match(await page.locator("#rows .ta-row").filter({ hasText: "bob" }).innerText(), /运行中|正常|启动中/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: "test-results/tenant-admin-" + width + ".png" });
      await click("已停用 1");
      assert.equal(await page.locator("#rows .ta-row").count(), 1);
      await click("恢复", alice);
      await click("恢复", dialog);
      await click("完成");
      await click("全部 2");
      assert.match(await alice.innerText(), /运行中|正常|启动中/);
      await click("删除", alice);
      await page.getByLabel("输入用户名确认删除").fill("alice");
      await confirm("删除");
      assert.equal(await alice.count(), 0);
      await page.getByLabel("搜索用户").fill("bob");
      assert.equal(await page.locator("#rows .ta-row").count(), 1);
      assert.deepEqual(errors, []);
      await page.close();
      console.log("Admin UI passed", width);
    } finally {
      self.close();
      server.close();
      if (live && deployed) docker(deployed, "down", "--volumes", "--remove-orphans");
      rmSync(dir, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
