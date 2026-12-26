// Exercise the real settings component with a stand-in for the main Tauri window.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: "jsx",
    contents: `
      import {createRoot} from "react-dom/client";
      import {I18nProvider} from "./hooks/useI18n";
      import {SettingsPanel} from "./components/SettingsPanel";
      import {getLastSettingsSection} from "./lib/settings-navigation";
      import {useDesktopConnection} from "./lib/desktop-connection";
      function RemoteWindow() {
        const {state, retry} = useDesktopConnection();
        return <><output>{state}</output><button onClick={retry}>Retry remote connection</button></>;
      }
      createRoot(document.getElementById("root")).render(<I18nProvider>
        <SettingsPanel initialSection={getLastSettingsSection(null)} openAtHome onClose={() => {}} />
        {window.__PI_REMOTE_WORKSPACE__ && <RemoteWindow />}
      </I18nProvider>);
    `,
  },
  bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
});
const css = (await Promise.all(["globals", "settings", "native-theme"].map(name =>
  readFile("app/" + name + ".css", "utf8")))).join("\n").replace(/^@import[^;]*;/gm, "");
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
try {
  for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      window.calls = [];
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === "get_desktop_api_token") return "t".repeat(48);
        window.calls.push({ command, args });
      } };
    });
    let saved;
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/workspaces") {
        assert.equal(route.request().headers()["x-pi-desktop-token"], "t".repeat(48));
        const body = route.request().postDataJSON();
        if (body.action === "save") saved = body.items;
        if (body.action === "select") assert.equal(body.id, saved[0].id);
        return route.fulfill({ json: { ok: true } });
      }
      if (path === "/app.js") return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: outputFiles[0].text });
      if (path.startsWith("/workspaces/")) return route.fulfill({ contentType: "text/html", body: "Workspace" });
      if (path !== "/") return route.abort();
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<style>' + css + '</style><div id="root"></div><script src="/app.js"></script>' });
    });
    await page.goto("https://desktop.test/");
    const button = name => page.getByRole("button", { name, exact: true });
    await button("Remote workspaces").click();
    await page.getByLabel("Connection name").fill("Work");
    await page.getByLabel("Server address").fill("https://pi.example/?password=private");
    await button("Save connection").click();
    await page.getByRole("alert").waitFor();
    await page.getByLabel("Server address").fill("https://pi.example/");
    await button("Save connection").click();
    await button("Connect").waitFor();
    await page.reload();
    if (width <= 640) await button("Remote workspaces").click();
    const [args] = saved;
    assert.equal(args.name, "Work");
    assert.equal(args.origin, "https://pi.example");
    assert.match(args.id, /^[a-f0-9]{32}$/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button("Connect").click();
    await page.waitForURL("https://desktop.test/workspaces/" + args.id);
    await page.goto("https://desktop.test/");
    if (width <= 640) await button("Remote workspaces").click();
    await button("Remove").click();
    await button("Remove").click();
    await button("Connect").waitFor({ state: "detached" });
    assert.equal(saved.length, 0);
    await page.close();
    console.log("Remote settings passed at", width);
  }

  const remote = await browser.newPage();
  remote.setDefaultTimeout(5000);
  const calls = [];
  await remote.exposeFunction("recordCommand", command => calls.push(command));
  await remote.addInitScript(() => {
    window.__PI_REMOTE_WORKSPACE__ = true;
    window.__TAURI_INTERNALS__ = { invoke: window.recordCommand };
  });
  let status = 200;
  let loads = 0;
  await remote.route("**/*", route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, "https://pi.example");
    if (url.pathname === "/api/home") return route.fulfill({ status, json: {} });
    if (url.pathname === "/login") return route.fulfill({ contentType: "text/html; charset=utf-8", body: "Login" });
    if (url.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: outputFiles[0].text });
    if (url.pathname !== "/") return route.abort();
    loads++;
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<div id="root"></div><script src="/app.js"></script>' });
  });
  const sessionUrl = "https://pi.example/?session=abc#message";
  await remote.goto(sessionUrl);
  const waitState = state => remote.waitForFunction(expected => document.querySelector("output")?.textContent === expected, state);
  await waitState("online");
  assert.equal(await remote.getByLabel("Server address").count(), 0);
  assert.equal(await remote.getByRole("button", { name: "Remote workspaces" }).count(), 0);
  status = 503;
  const check = () => remote.evaluate(() => window.dispatchEvent(new Event("online")));
  await check();
  await waitState("checking");
  await check();
  await waitState("offline");
  const retry = remote.getByRole("button", { name: "Retry remote connection" });
  await retry.click();
  await waitState("offline");
  assert.equal(loads, 1);
  status = 200;
  await Promise.all([remote.waitForEvent("load"), retry.click()]);
  await waitState("online");
  assert.equal(remote.url(), sessionUrl);
  assert.equal(loads, 2);
  status = 401;
  await check();
  await remote.waitForURL("**/login?*");
  assert.equal(new URL(remote.url()).searchParams.get("next"), "/?session=abc#message");
  assert.deepEqual(calls, []);
  console.log("Remote retry and reauthentication passed without native commands");
} finally {
  await browser.close();
}
