"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { activeId } from "@/lib/workspace-scope";
import { catalog, control, markOnline, onlineIds, saveCatalog, switchWorkspace } from "@/lib/workspace-client";
import { isDesktopHost } from "@/lib/desktop-updater";
import { remoteOrigin, type RemoteWorkspace } from "@/lib/remote-workspaces";
import { ConfigButton } from "./SettingsUi";

export function RemoteWorkspaceSection() {
  return isDesktopHost() ? <Connections /> : null;
}

function Connections() {
  const { t } = useI18n();
  const [items, setItems] = useState(catalog);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState("");
  const [error, setError] = useState("");

  const [editing, setEditing] = useState("");
  const [label, setLabel] = useState("");

  async function save(next: RemoteWorkspace[]) {
    setBusy("save");
    try {
      await saveCatalog(next);
      for (const item of items) if (!next.some(n => n.id === item.id)) markOnline(item.id, false);
      if (next.length > items.length) { setName(""); setAddress(""); }
      setItems(next);
      setRemoving("");
      setEditing("");
      setError("");
      if (activeId !== "local" && !next.some(n => n.id === activeId)) await switchWorkspace("local");
    } catch { setError("failed"); }
    finally { setBusy(""); }
  }

  function move(index: number, by: number) {
    const next = [...items];
    next.splice(index + by, 0, ...next.splice(index, 1));
    void save(next);
  }

  async function connect(item: RemoteWorkspace, disconnect = false) {
    setBusy(item.id);
    setError("");
    try {
      if (!disconnect) await switchWorkspace(item.id);
      else {
        await control("disconnect", item.id);
        markOnline(item.id, false);
        if (activeId === item.id) await switchWorkspace("local");
      }
    } catch {
      setError("failed");
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="settings-general">
      <h2 className="settings-general-title">{t("remoteWorkspace.title")}</h2>
      <p className="settings-general-description">{t("remoteWorkspace.description")}</p>
      {items.map((item, index) => (
        <div key={item.id} className="remote-access-step">
          <strong className="settings-option-title">{item.name}</strong>
          <span className="settings-option-hint">{item.origin}</span>
          {removing === item.id && <span className="settings-option-hint">{t("remoteWorkspace.confirm")}</span>}
          <div className="network-proxy-actions">
            {editing === item.id ? <>
              <input className="mcp-add-input" maxLength={64} value={label} onChange={e => setLabel(e.target.value)} />
              <ConfigButton size="small" disabled={!!busy || !label.trim()} onClick={() => save(items.map(n => n.id === item.id ? {...n, name: label.trim()} : n))}>{t("remoteWorkspace.save")}</ConfigButton>
              <ConfigButton size="small" onClick={() => setEditing("")}>{t("remoteWorkspace.cancel")}</ConfigButton>
            </> : removing === item.id ? <>
              <ConfigButton size="small" onClick={() => setRemoving("")}>{t("remoteWorkspace.cancel")}</ConfigButton>
              <ConfigButton size="small" variant="danger" disabled={!!busy} onClick={() => save(items.filter(i => i.id !== item.id))}>
                {t("remoteWorkspace.remove")}
              </ConfigButton>
            </> : <>
              {activeId !== item.id && <ConfigButton size="small" disabled={!!busy} onClick={() => void connect(item)}>
                {t(busy === item.id ? "remoteWorkspace.busy" : "remoteWorkspace.connect")}
              </ConfigButton>}
              {onlineIds().includes(item.id) && <ConfigButton size="small" disabled={!!busy} onClick={() => void connect(item, true)}>{t("remoteWorkspace.disconnect")}</ConfigButton>}
              <ConfigButton size="small" disabled={!!busy} onClick={() => { setLabel(item.name); setEditing(item.id); }}>{t("remoteWorkspace.rename")}</ConfigButton>
              <ConfigButton size="small" disabled={!!busy || !index} onClick={() => move(index, -1)}>{t("remoteWorkspace.moveUp")}</ConfigButton>
              <ConfigButton size="small" disabled={!!busy || index === items.length - 1} onClick={() => move(index, 1)}>{t("remoteWorkspace.moveDown")}</ConfigButton>
              <ConfigButton size="small" variant="ghost" disabled={!!busy} onClick={() => setRemoving(item.id)}>
                {t("remoteWorkspace.remove")}
              </ConfigButton>
            </>}
          </div>
        </div>
      ))}
      <form className="remote-access-step" onSubmit={event => {
        event.preventDefault();
        const origin = remoteOrigin(address);
        if (!origin || !name.trim()) return setError("invalid");
        save([...items, { id: crypto.randomUUID().replaceAll("-", ""), name: name.trim(), origin }]);

      }}>
        <label className="settings-option-hint">
          {t("remoteWorkspace.name")}
          <input className="mcp-add-input" required maxLength={64} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label className="settings-option-hint">
          {t("remoteWorkspace.address")}
          <input className="mcp-add-input" required placeholder="https://pi.example.com" autoComplete="off"
            value={address} onChange={e => setAddress(e.target.value)} />
        </label>
        <div className="network-proxy-actions">
          <ConfigButton type="submit" disabled={!!busy || !name.trim() || !address.trim()}>{t("remoteWorkspace.save")}</ConfigButton>
        </div>
      </form>
      {error && <p role="alert" className="settings-general-error">{t("remoteWorkspace." + error)}</p>}
    </section>
  );
}
