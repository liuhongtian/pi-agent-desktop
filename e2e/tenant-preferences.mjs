// Run only against a disposable tenant on a loopback port, with a test password.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const password = process.env.PI_TEST_PASSWORD;
assert.ok(password);
const url = "http://picker.test:" + Number(process.env.PI_TEST_PORT);
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
  args: ["--no-proxy-server", "--host-resolver-rules=MAP picker.test 127.0.0.1"],
});
const endpoint = "/api/appearance/preferences";
async function open(remoteWindow, cached) {
  const page = await browser.newPage({ colorScheme: "light" });
  page.setDefaultTimeout(30000);
  if (remoteWindow) await page.addInitScript(() => {
    Object.defineProperty(window, "__PI_REMOTE_WORKSPACE__", { value: true });
  });
  await page.goto(url + "/login", { waitUntil: "commit" });
  assert.equal(await page.evaluate(async ({ password, cached }) => {
    for (const [k, v] of Object.entries(cached)) localStorage.setItem(k, v);
    return (await fetch("/api/web-auth", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
    })).status;
  }, { password, cached }), 200);
  const restored = page.waitForResponse(r => r.url().endsWith(endpoint));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  assert.equal((await restored).status(), 200);
  return page;
}
async function edit(page, selector) {
  const saved = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === "PATCH");
  await page.locator(selector).click();
  assert.equal((await saved).status(), 200);
}
async function check(page, lang, theme) {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(([lang, theme]) => document.documentElement.lang === lang &&
    document.documentElement.dataset.theme === theme, [lang, theme]);
}
try {
  const a = await open(false, { "pi-locale": "zh-CN", "pi-theme": "dark", "pi-chat-drafts-v1": "private" });
  await a.waitForFunction(async path => (await (await fetch(path)).json())["pi-theme"] === "dark", endpoint);
  const b = await open(true, { "pi-locale": "en", "pi-theme": "light" });
  await check(b, "zh-CN", "dark");
  await b.locator('.sidebar-chrome-button[aria-haspopup="dialog"]').first().click();
  await b.locator(".settings-section-tab").filter({ hasText: "常规" }).click();
  await edit(b, '.settings-language-option:has-text("English")');
  await check(a, "en", "dark");
  await a.locator('.sidebar-chrome-button[aria-haspopup="dialog"]').first().click();
  await a.locator(".settings-section-tab").filter({ hasText: "Appearance" }).click();
  await edit(a, '.settings-theme-option:has(input[value="light"])');
  await check(b, "en", "light");
  const c = await open(false, {});
  await check(c, "en", "light");
  const prefs = await c.evaluate(async path => (await fetch(path)).json(), endpoint);
  assert.equal(prefs["pi-theme"], "light");
  assert.equal(prefs["pi-locale"], "en");
  assert.ok(!("pi-chat-drafts-v1" in prefs));
  console.log("PASS: existing browser, remote desktop window flag, fresh browser, two-way changes");
} finally {
  await browser.close();
}
