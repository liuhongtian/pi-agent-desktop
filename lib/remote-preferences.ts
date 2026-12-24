import { applyRemotePref, getPref, onPrefWrite } from "./app-prefs";
import { allowed, preferences, sharedKeys, type Preferences } from "./ui-preferences";

const url = "/api/appearance/preferences";

// One request at a time. Edits made while a read or write is in flight
// take precedence over its response. Never send a whole cached snapshot.
export function syncRemotePreferences() {
  let stopped = false;
  let ready = false;
  let running = false;
  let pending: Preferences = {};

  async function request(patch?: Preferences, initial = false) {
    const response = await fetch(url + (initial ? "?initial=1" : ""), {
      cache: "no-store", signal: AbortSignal.timeout(10000),
      ...(patch && { method: "PATCH", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }),
    });
    if (response.status === 204) { stop(); return {}; }
    if (!response.ok) throw new Error("Preference sync failed");
    return preferences(await response.json());
  }

  async function sync() {
    if (stopped || running) return;
    running = true;
    let sent: Preferences = {};
    try {
      do {
        sent = ready ? pending : {};
        if (ready) pending = {};
        let remote = await request(Object.keys(sent).length ? sent : undefined);
        if (stopped) return;
        if (!ready) {
          const seed: Preferences = {};
          for (const key of sharedKeys) {
            const value = getPref(key);
            if (remote[key] === undefined && pending[key] === undefined && value !== null && allowed(key, value)) seed[key] = value;
          }
          if (Object.keys(seed).length) remote = await request(seed, true);
          if (stopped) return;
          ready = true;
        }
        for (const key of sharedKeys) {
          const value = remote[key];
          if (value !== undefined && pending[key] === undefined) applyRemotePref(key, value);
        }
      } while (Object.keys(pending).length && !stopped);
    } catch {
      // Retry on focus, reconnect or the next visible interval.
      pending = { ...sent, ...pending };
    } finally {
      running = false;
    }
  }

  const unsubscribe = onPrefWrite((key, value) => {
    if (!allowed(key, value)) return;
    pending[key] = value;
    void sync();
  });
  const refresh = () => { if (!document.hidden) void sync(); };
  const timer = window.setInterval(refresh, 15000);
  window.addEventListener("focus", refresh);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", refresh);
  function stop() {
    stopped = true;
    unsubscribe();
    window.clearInterval(timer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", refresh);
  }
  void sync();
  return stop;
}
