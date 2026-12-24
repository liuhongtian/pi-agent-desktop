// Run against a disposable tenant: node e2e/tenant-project-picker.mjs <image>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const password = randomUUID();
const container = docker("run", "--rm", "-d", "-p", "127.0.0.1::30141",
  "-e", "PI_TENANT_WORKSPACE=/workspace", "-e", "PI_WEB_ALLOWED_HOSTS=picker.test",
  "-e", "PI_WEB_PASSWORD=" + password, "-e", "PI_WEB_SKIP_VERSION_CHECK=1",
  process.argv[2] ?? "pi-tenant-runtime:local");
let browser;
try {
  const url = "http://" + docker("port", container, "30141/tcp");
  for (let i = 0; i < 60; i++) {
    if (await fetch(url).then(r => r.status < 500, () => false)) break;
    await delay(500);
  }
  await mkdir("test-results", { recursive: true });
  browser = await chromium.launch({
    channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    args: ["--no-proxy-server", "--host-resolver-rules=MAP picker.test 127.0.0.1"],
  });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 780 }, locale: "en-US", colorScheme: width === 390 ? "dark" : "light" });
    page.setDefaultTimeout(20000);
    try {
      await page.goto(url.replace("127.0.0.1", "picker.test") + "/login", { waitUntil: "domcontentloaded", timeout: 60000 });
      const login = await page.evaluate(async password => (await fetch("/api/web-auth", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
      })).status, password);
      assert.equal(login, 200);
      page.on("pageerror", error => console.error(error.message));
      await page.goto(new URL("/", page.url()).href);
      const add = page.getByText("Add project", { exact: true });
      const show = page.getByRole("button", { name: "Show sidebar", exact: true });
      await add.or(show).first().waitFor();
      if (await show.isVisible()) await show.click();
      await add.click();
      const panel = page.locator(".project-picker-modal-shell");
      const browse = panel.getByRole("button", { name: /Open Folder/i });
      await browse.waitFor();
      await panel.screenshot({ path: `test-results/projects-${width}.png` });
      await browse.click();
      const path = page.locator("#directory-path");
      await page.waitForFunction(() => document.querySelector("#directory-path")?.value === "/workspace");
      await page.getByRole("button", { name: "New directory" }).click();
      const project = "demo-" + width;
      await page.getByPlaceholder("Enter a directory name").fill(project);
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.waitForFunction(name => document.querySelector("#directory-path")?.value === "/workspace/" + name, project);
      assert.equal(await path.inputValue(), "/workspace/" + project);
      const validated = page.waitForResponse(r => r.url().endsWith("/api/cwd/validate"));
      await page.getByRole("button", { name: "Select this folder" }).click();
      assert.ok((await validated).ok());
      await panel.waitFor({ state: "detached" });
      docker("exec", container, "test", "-d", "/workspace/" + project);
      console.log("Created and selected", project);
    } catch (error) {
      await page.screenshot({ path: "test-results/project-picker-error.png" });
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  docker("stop", "-t", "2", container);
}
