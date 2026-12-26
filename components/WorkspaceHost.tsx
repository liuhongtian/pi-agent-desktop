"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { APP_PREF_KEYS, setPrefJson } from "@/lib/app-prefs";
import { isDesktopHost } from "@/lib/desktop-updater";
import { openExternal, reportDesktopReadyNative } from "@/lib/desktop-native";
import { activeId, integratedRemote } from "@/lib/workspace-scope";
import { bindWorkspaceDocument, catalog, control, markOnline, saveCatalog, switchWorkspace } from "@/lib/workspace-client";
import { WindowControls } from "./desktop/WindowControls";
import { AppShell } from "./AppShell";

type Device = { code: string; url: string; interval: number };

export function WorkspaceHost() {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [sso, setSso] = useState(false);
  const [device, setDevice] = useState<Device>();
  const [password, setPassword] = useState("");

  useEffect(() => {
    let stopped = false;
    let checking = false;
    async function check(initial = false) {
      if (checking) return;
      checking = true;
      try {
        if (!isDesktopHost()) {
          if (integratedRemote) location.replace("/");
          else setReady(true);
          return;
        }
        if (initial) {
          const list = await control("list");
          if (stopped) return;
          if (list.initialized) setPrefJson(APP_PREF_KEYS.remoteWorkspaces, list.items);
          else if (catalog().length) await saveCatalog(catalog());
          if (!integratedRemote) {
            if (!location.search && !sessionStorage.getItem("pi-navigation") &&
              catalog().some(item => item.id === list.last)) {
              await switchWorkspace(list.last);
              return;
            }
            setReady(true);
            return;
          }
          if (!catalog().some(item => item.id === activeId)) return location.replace("/");
        }
        const status = await control("status", activeId);
        if (stopped) return;
        if (status.authenticated) bindWorkspaceDocument();
        markOnline(activeId, status.authenticated);
        setSso(!!status.sso);
        setReady(status.authenticated);
        if (!status.authenticated) void reportDesktopReadyNative("workspace-login");
      } catch (e) {
        if (stopped || !initial) return;
        if (!integratedRemote) setReady(true);
        else {
          setError(e instanceof Error ? e.message : "failed");
          void reportDesktopReadyNative("workspace-login");
        }
      } finally {
        checking = false;
        if (!stopped) { setBusy(false); setLoaded(true); }
      }
    }
    void check(true);
    const expired = () => void check();
    if (integratedRemote) window.addEventListener("pi-workspace-auth-check", expired);
    return () => { stopped = true; window.removeEventListener("pi-workspace-auth-check", expired); };
  }, []);

  async function login(action: "password" | "start" | "poll") {
    setBusy(true);
    setError("");
    setPassword("");
    try {
      const data = await control(action, activeId, action === "password" ? { password } : {});
      if (data.authenticated) {
        bindWorkspaceDocument();
        markOnline(activeId, true);
        setDevice(undefined);
        setReady(true);
      } else if (action === "start") setDevice(data);
      else if (action === "poll" && data.interval) setDevice(d => d && ({ ...d, interval: data.interval }));
      else throw new Error("denied");
    } catch (e) {
      setDevice(undefined);
      setError(e instanceof Error ? e.message : "failed");
    } finally { setBusy(false); }
  }

  useEffect(() => {
    if (!device || busy) return;
    const timer = setTimeout(() => void login("poll"), device.interval * 1000);
    return () => clearTimeout(timer);
  });

  if (ready) return <AppShell />;
  if (!integratedRemote || !loaded) return null;
  const item = catalog().find(i => i.id === activeId);
  const retry = error && !["denied", "throttled"].includes(error);
  return <main className="workspace-login">
    <div className="workspace-login-controls" data-tauri-drag-region><WindowControls /></div>
    <form onSubmit={e => { e.preventDefault(); if (!busy) void login("password"); }}>
      <h2>{item?.name}</h2>
      <span>{item?.origin}</span>
      {device ? <>
        <p>{t("remoteWorkspace.code")}</p>
        <strong>{device.code}</strong>
        <a onClick={e => { e.preventDefault(); void openExternal(device.url); }} href={device.url} target="_blank" rel="noreferrer">{device.url}</a>
        <button type="button" disabled={busy} onClick={() => setDevice(undefined)}>{t("remoteWorkspace.cancel")}</button>
      </> : retry ? <button type="button" onClick={() => location.reload()}>{t("remoteWorkspace.connect")}</button> : <>
        {!sso && <>
          <input className="mcp-add-input" disabled={busy} type="password" autoComplete="current-password" required
            placeholder={t("remoteWorkspace.password")} value={password} onChange={e => setPassword(e.target.value)} />
          <button disabled={busy}>{t(busy ? "remoteWorkspace.busy" : "remoteWorkspace.connect")}</button>
        </>}
        <button type="button" disabled={busy} onClick={() => void login("start")}>{t("remoteWorkspace.sso")}</button>
      </>}
      {error && <p role="alert">{t("remoteWorkspace." + (["denied","throttled","offline","incompatible","unprotected"].includes(error) ? error : "failed"))}</p>}
      <button type="button" onClick={() => void switchWorkspace("local").catch(() => location.replace("/"))}>{t("remoteWorkspace.local")}</button>
    </form>
  </main>;
}
