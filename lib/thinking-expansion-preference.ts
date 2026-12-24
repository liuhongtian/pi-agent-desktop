import { APP_PREF_KEYS, getPref, onRemotePref, setPref } from "./app-prefs.ts";
const STORAGE_KEY = APP_PREF_KEYS.thinkingExpanded;

// Broadcast so already-mounted ThinkingBlock instances update when the
// preference changes in the settings panel.
export const THINKING_EXPANDED_EVENT = "pi-thinking-expanded-changed";

onRemotePref(key => {
  if (key === STORAGE_KEY) window.dispatchEvent(new Event(THINKING_EXPANDED_EVENT));
});

export function isThinkingExpandedByDefault(): boolean {
  return getPref(STORAGE_KEY) === "true";
}

export function setThinkingExpandedByDefault(expanded: boolean): void {
  setPref(STORAGE_KEY, String(expanded));
  if (getPref(STORAGE_KEY) !== String(expanded)) return;
  window.dispatchEvent(new Event(THINKING_EXPANDED_EVENT));
}
