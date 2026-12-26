import { isDesktopHost } from "./desktop-updater";

let tenant: Promise<boolean> | undefined;
export function hasPreferenceStorage() {
  if (isDesktopHost()) return Promise.resolve(true);
  return tenant ??= fetch("/api/appearance/preferences", {
    cache: "no-store", signal: AbortSignal.timeout(10000),
  }).then(response => {
    if (response.status === 204 || response.status === 404) return false;
    if (response.status !== 200) throw Error("Preference storage unavailable");
    return true;
  }).catch(error => { tenant = undefined; throw error; });
}
