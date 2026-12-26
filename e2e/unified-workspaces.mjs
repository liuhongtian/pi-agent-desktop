// Exercise the real login, workspace groups, fetch/SSE adapter and storage
// across main-window navigations. No tenant or desktop credentials required.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: "jsx", contents: `
    import { createRoot } from "react-dom/client";
    import Home from "./app/page";
    createRoot(document.querySelector("main")).render(<Home />);
  ` },
  plugins: [{ name: "test-shell", setup(build) {
    build.onLoad({ filter: /[\\/]AppShell\.tsx$/ }, () => ({ loader: "tsx", contents: `
      import { WorkspaceGroups, WorkspaceBadge } from "./WorkspaceGroups";
      import { activeId } from "../lib/workspace-scope";
      import { APP_PREF_KEYS as keys, getPref, setPref } from "../lib/app-prefs";
      import { isTauriDesktop } from "../lib/desktop-native";
      import { useEffect } from "react";
      import { usePhrases, savePhrases } from "../hooks/usePhrases";
      export function AppShell() {
        const phrases = usePhrases();
        useEffect(() => {
          fetch("/api/models");
          const es = new EventSource("/api/agent/same/events");
          return () => es.close();
        }, []);
        return <aside style={{width:260}} data-workspace={activeId} data-native={isTauriDesktop()}>
          <WorkspaceBadge />
          <output>{phrases.items[0]?.text}</output>
          <button disabled={phrases.status !== "ready"} onClick={() => savePhrases([{title:"example",text:location.hostname}])}>Save phrase</button>
          <WorkspaceGroups phrases={<span>Phrases</span>} />
          <input aria-label="draft" defaultValue={getPref(keys.chatDrafts) ?? ""}
            onChange={e => setPref(keys.chatDrafts,e.target.value)} />
          <input aria-label="locale" defaultValue={getPref(keys.locale) ?? ""}
            onChange={e => setPref(keys.locale,e.target.value)} />
        </aside>;
      }
    ` }));
  } }],
  bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
});
const css = (await Promise.all(["globals","settings","native-theme"].map(name =>
  readFile("app/" + name + ".css","utf8")))).join("\n").replace(/^@import[^;]*;/gm,"");
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined });
try {
  const items = ["Work", "SSO"].map((name,i) => ({ name, origin: "https://pi.example", id: (i ? "b" : "a").repeat(32) }));
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const loggedIn = new Set();
  const requests = [];
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: {label:"main"} }, invoke: async cmd => cmd === "get_desktop_api_token" ? "t".repeat(48) : null };
  });
  const libraries = new Map();
  const handle = route => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    if (req.isNavigationRequest()) return route.fulfill({ contentType: "text/html; charset=utf-8",
      body: "<style>" + css + "</style><main></main><script src='/test.js'></script>" });
    if (pathname === "/test.js") return route.fulfill({ contentType:"text/javascript", body: outputFiles[0].text });
    if (pathname === "/api/workspaces") {
      assert.equal(req.headers()["x-pi-desktop-token"], "t".repeat(48));
      const { action, id } = req.postDataJSON();
      if (action === "list") return route.fulfill({ json: { initialized: true, items } });
      if (action === "start") return route.fulfill({ status:202, json: { url:"https://login.example",code:"verify",interval:1 } });
      if (action === "password" || action === "poll") loggedIn.add(id);
      return route.fulfill({ json: { authenticated: loggedIn.has(id), sso: id === items[1].id } });
    }
    requests.push(pathname);
    if (pathname === "/api/phrases") {
      const key = new URL(req.url()).hostname;
      if (req.method() === "PUT") libraries.set(key, req.postDataJSON());
      return route.fulfill({json: libraries.get(key) ?? []});
    }
    if (pathname.endsWith("/events")) return route.fulfill({ status:204 });
    return route.fulfill({ json: { runningSessionIds: [] } });
  };
  await context.route("**/*", handle);
  const active = id => page.locator('aside[data-workspace="' + id + '"]').waitFor();
  const click = name => page.getByRole("button",{name,exact:true}).last().click();
  await page.goto("https://desktop.test/");
  await active("local");
  await click("Save phrase");
  await page.getByText("desktop.test",{exact:true}).waitFor();
  await page.getByLabel("draft").fill("local only");
  await page.getByLabel("locale").fill("en");
  for (const [i,item] of items.entries()) {
    await page.setViewportSize({width:i ? 320 : 1280,height:760});
    await click(item.name);
    await page.locator(".workspace-login form button:enabled").first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.PI_CAPTURE_WORKSPACES) await page.screenshot({path: "test-results/login-" + i + ".png"});
    requests.length = 0;
    if (i) {
      await click("Enterprise SSO");
      await page.getByText("verify").waitFor();
    } else {
      await page.locator('input[type=password]').fill("example");
      await click("Connect");
    }
    await active(item.id);
    assert.equal(await page.locator("aside").getAttribute("data-native"),"false");
    assert.equal(await page.getByLabel("locale").inputValue(),"en");
    assert.equal(await page.getByLabel("draft").inputValue(),"");
    await page.getByLabel("draft").fill(item.name);
    await page.getByText("desktop.test",{exact:true}).waitFor();
    if (process.env.PI_CAPTURE_WORKSPACES) await page.screenshot({path: "test-results/groups-" + i + ".png"});
    await page.waitForLoadState("networkidle");
    for (const path of ["models","agent/same/events"]) {
      assert.ok(requests.includes("/api/workspaces/" + item.id + "/" + path));
      assert.ok(!requests.includes("/api/" + path));
    }
    assert.ok(requests.includes("/api/phrases"));
    assert.equal(await page.getByText("Phrases",{exact:true}).count(),1);
  }
  await click("Work");
  await active(items[0].id);
  assert.equal(await page.getByLabel("draft").inputValue(),"Work");
  await click("Local");
  await active("local");
  assert.equal(await page.getByLabel("draft").inputValue(),"local only");
  assert.equal(loggedIn.size,2);
  // A regular browser has no desktop bridge. Its library belongs to its tenant.
  const web = await page.context().newPage();
  web.setDefaultTimeout(5000);
  await web.goto("https://pi.example/");
  await web.getByText("Save phrase").click();
  await web.getByText("pi.example",{exact:true}).waitFor();
  const secondContext = await browser.newContext();
  await secondContext.route("**/*", handle);
  const other = await secondContext.newPage();
  other.setDefaultTimeout(5000);
  await other.goto("https://pi.example/");
  await other.getByText("pi.example",{exact:true}).waitFor();
  assert.equal(libraries.get("desktop.test")[0].text,"desktop.test");
  assert.equal(libraries.get("pi.example")[0].text,"pi.example");
  assert.deepEqual(errors, []);
  console.log("Single-window password, SSO, local return, drafts, shared preferences, fetch and SSE passed.");
} finally { await browser.close(); }
