import { useSyncExternalStore } from "react";
import { APP_PREF_KEYS, getPref, onRemotePref, setPref } from "../lib/app-prefs";

export type EnterSendMode = "enter" | "ctrlEnter";

export const ENTER_SEND_MODE_STORAGE_KEY = APP_PREF_KEYS.enterSendMode;
export const ENTER_SEND_MODE_DEFAULT: EnterSendMode = "enter";

function readStoredMode(): EnterSendMode {
  return getPref(ENTER_SEND_MODE_STORAGE_KEY) === "ctrlEnter" ? "ctrlEnter" : ENTER_SEND_MODE_DEFAULT;
}

let mode: EnterSendMode | null = null;
const listeners = new Set<() => void>();

onRemotePref(key => {
  if (key !== ENTER_SEND_MODE_STORAGE_KEY) return;
  mode = readStoredMode();
  listeners.forEach(listener => listener());
});

function getSnapshot(): EnterSendMode {
  if (mode === null) mode = readStoredMode();
  return mode;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setEnterSendMode(next: EnterSendMode): void {
  mode = next;
  setPref(ENTER_SEND_MODE_STORAGE_KEY, next);
  listeners.forEach((listener) => listener());
}

export function useEnterSendMode(): EnterSendMode {
  return useSyncExternalStore(subscribe, getSnapshot, () => ENTER_SEND_MODE_DEFAULT);
}
