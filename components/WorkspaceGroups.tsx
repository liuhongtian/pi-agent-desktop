"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";
import { isDesktopHost } from "@/lib/desktop-updater";
import { restoreTerminalTabs } from "./terminal-tab-state";
import { activeId, scopedKey } from "@/lib/workspace-scope";
import { catalog, control, markOnline, onlineIds, switchWorkspace, workspaceChanged, workspaceFetch } from "@/lib/workspace-client";

function useGroups() {
  const { t } = useI18n();
  const [, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh(n => n + 1);
    window.addEventListener(workspaceChanged, update);
    return () => window.removeEventListener(workspaceChanged, update);
  }, []);
  const items = isDesktopHost() ? catalog() : [];
  return items.length ? [{ id: "local", name: t("remoteWorkspace.local"), origin: "" }, ...items] : [];
}

export function WorkspaceBadge() {
  const item = useGroups().find(item => item.id === activeId);
  return item ? <bdi className="workspace-badge" title={item.origin || item.name}>{item.name}</bdi> : null;
}

const views = ["tasks", "knowledge", "connections", "scheduled", "artifacts"];
type Summary = { sessions: SessionInfo[]; chatWorkspaceCwd: string };

function BackgroundGroup({ id, name, origin }: { id: string; name: string; origin: string }) {
  const { t } = useI18n();
  const connected = id === "local" || onlineIds().includes(id);
  const [open, setOpen] = useState(false);
  const [offline, setOffline] = useState(false);
  const [summary, setSummary] = useState<Summary>();
  const [running, setRunning] = useState(0);
  const [finished, setFinished] = useState("");
  useEffect(() => {
    if (!connected) return;
    const abort = new AbortController();
    const key = scopedKey("pi-background-running", id);
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { tabs } = restoreTerminalTabs(sessionStorage.getItem(scopedKey("pi-web:terminal-tabs", id)));
        if (tabs.length) {
          void workspaceFetch(id, "/api/terminal/lease", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(tabs.map(tab => tab.id)), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
          }).catch(() => {});
        }
        const res = await workspaceFetch(id, "/api/agent/running", {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]), cache: "no-store",
        });
        if (res.status === 401 && origin && !abort.signal.aborted) return markOnline(id, false);
        if (!res.ok) throw Error();
        const ids: string[] = (await res.json()).runningSessionIds;
        if (abort.signal.aborted) return;
        const previous: string[] = JSON.parse(sessionStorage.getItem(key) || "[]");
        const done = previous.find(i => !ids.includes(i));
        if (done) setFinished(done);
        sessionStorage.setItem(key, JSON.stringify(ids));
        setRunning(ids.length);
        setOffline(false);
      } catch { if (!abort.signal.aborted) setOffline(true); }
      if (!abort.signal.aborted) timer = setTimeout(poll, 15000);
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [id, connected, origin]);

  async function expand() {
    setOpen(!open);
    if (open) return;
    try {
      const res = await workspaceFetch(id, "/api/sessions", { cache: "no-store" });
      if (!res.ok) throw Error();
      setSummary(await res.json());
    } catch { setOffline(true); }
  }
  const chats: SessionInfo[] = [];
  const projects = new Map<string, SessionInfo[]>();
  for (const item of summary?.sessions ?? []) {
    if (item.workspaceKind === "chat" || item.cwd === summary?.chatWorkspaceCwd) chats.push(item);
    else {
      const root = item.projectRoot || item.cwd;
      if (!projects.has(root)) projects.set(root, []);
      projects.get(root)!.push(item);
    }
  }
  const session = (value: string) => void switchWorkspace(id, "?session=" + encodeURIComponent(value));
  const rows = (items: SessionInfo[]) => items.map(s =>
    <button key={s.id} title={s.cwd} onClick={() => session(s.id)}>{s.name || s.firstMessage || s.id}</button>);
  return <>
    <div className="workspace-row">
      {connected && <button aria-expanded={open} aria-label={name} onClick={expand}>{open ? "▾" : "▸"}</button>}
      <button className="workspace-name" title={origin || name} onClick={() => void switchWorkspace(id)}>{name}</button>
      {!connected ? <button onClick={() => void switchWorkspace(id)}>{t("remoteWorkspace.connect")}</button>
        : offline ? <span title={t("remoteWorkspace.offline")}>!</span>
        : <span>{running ? t("sidebar.tasksRunning", { count: running }) : "●"}</span>}
    </div>
    {finished && connected && <button className="workspace-link" onClick={() => session(finished)}>{t("remoteWorkspace.finished")}</button>}
    {open && connected && <div className="workspace-links">
      {summary?.chatWorkspaceCwd && <button onClick={() => void switchWorkspace(id, "?cwd=" + encodeURIComponent(summary.chatWorkspaceCwd))}>＋ {t("sidebar.newChat")}</button>}
      {views.map(view => <button key={view} onClick={() => void switchWorkspace(id, "?view=" + view)}>{t("sidebar." + view)}</button>)}
      {chats.length > 0 && <details><summary>{t("sidebar.chats")} · {chats.length}</summary>{rows(chats)}</details>}
      {projects.size > 0 && <details open>
        <summary>{t("sidebar.projects")} · {projects.size}</summary>
        {[...projects].map(([root, items]) => <details key={root}>
          <summary title={root}>{root.split(/[\\/]/).pop() || root}</summary>
          <button onClick={() => void switchWorkspace(id, "?cwd=" + encodeURIComponent(root))}>＋ {t("sidebar.newChat")}</button>
          {rows(items)}
        </details>)}
      </details>}
      {origin && <button onClick={() => void control("disconnect", id).then(() => markOnline(id, false))}>{t("remoteWorkspace.disconnect")}</button>}
    </div>}
  </>;
}

export function WorkspaceGroups({ phrases }: { phrases?: ReactNode }) {
  const groups = useGroups();
  const current = groups.find(i => i.id === activeId);
  const [folded, setFolded] = useState(false);
  if (!current) return <>{phrases}</>;
  return <>
    {phrases}
    <div className="workspace-groups" data-folded={folded}>
      {groups.filter(i => i.id !== activeId).map(i => <BackgroundGroup key={i.id} {...i} />)}
    </div>
    <button className="workspace-current" title={current.origin || current.name} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
      {folded ? "▸ " : "▾ "}{current.name}
    </button>
  </>;
}
