/**
 * Unified app preference storage. Backed by localStorage in both the web UI
 * and the Tauri WebView so prefs survive reloads. Theme is additionally mirrored
 * into the desktop app config dir (see `set_ui_theme`) so cold starts keep the
 * choice even if the local server port / origin changes.
 */

import { scopedKey } from "./workspace-scope.ts";

export const APP_PREF_KEYS = {
  remoteWorkspaces: "pi-web:remote-workspaces",
  theme: "pi-theme",
  lightPalette: "pi-palette-light",
  darkPalette: "pi-palette-dark",
  fonts: "pi-fonts",
  chatBackground: "pi-chat-background",
  phrases: "pi-phrases",
  locale: "pi-locale",
  chatWidth: "pi-chat-content-width",
  chatFontSize: "pi-chat-content-font-size",
  enterSendMode: "pi-enter-send-mode",
  thinkingExpanded: "pi-thinking-expanded",
  soundEnabled: "pi-sound-enabled",
  quoteSelectionEnabled: "pi-quote-selection-enabled",
  sidebarWidth: "pi-sidebar-width",
  rightPanelWidth: "pi-right-panel-width",
  /** "bottom" docks the terminals below the chat; anything else is the right panel. Desktop layout only. */
  terminalPosition: "pi-web:terminal-position",
  terminalDockHeight: "pi-web:terminal-dock-height",
  unreadSessionIds: "pi-web:unread-session-ids",
  /** Project roots moved to the sidebar's Archive group (see lib/archived-projects.ts). */
  archivedProjects: "pi-web:archived-projects",
  /** "1" while the sidebar Archive group is unfolded; folded by default. */
  archiveExpanded: "pi-web:archive-expanded",
  /** Sidebar Projects pane layout: grouped project tree or chronological sessions. */
  projectViewMode: "pi-web:project-view-mode",
  /** Project roots whose session list is folded in the sidebar tree. */
  collapsedProjects: "pi-web:collapsed-projects",
  /** Project root -> additional five-session pages shown past the preview cap. */
  expandedProjects: "pi-web:expanded-projects",
  /** "1" while the sidebar Chats section is folded. */
  collapsedChats: "pi-web:collapsed-chats",
  /** Session ids whose subagent / side chat rows the user unfolded (folded by default, #237). */
  expandedSubagentRows: "pi-web:expanded-subagent-rows",
  /** Projects header fold; independent of individual project/archive folds. */
  collapsedProjectsSection: "pi-web:collapsed-projects-section",
  collapsedPinnedProjectsSection: "pi-web:collapsed-pinned-projects-section",
  /** Additional five-chat pages shown past the Chats preview cap. */
  chatSessionPages: "pi-web:chat-session-pages",
  /** Chat session ids pinned to the top of the Chats section. */
  pinnedChats: "pi-web:pinned-chats",
  pinnedSessions: "pi-web:pinned-sessions",
  pinnedProjects: "pi-web:pinned-projects",
  /** "tree" shows the Git changes as folders (F2); anything else is the flat list. */
  changesViewMode: "pi-web:sidebar-changes-view-mode",
  /** Chat session ids hidden from the Chats section until "Show archived". */
  archivedChats: "pi-web:archived-chats",
  /** Project session ids hidden from their project until "Show archived" (#200). */
  archivedSessions: "pi-web:archived-sessions",
  updateSnooze: "pi-web:update-snooze",
  /** First-seen time and outcome of the one-time "star us on GitHub" prompt. */
  starPrompt: "pi-web:star-prompt",
  closeQuits: "pi-desktop-close-quits",
  notifyOnComplete: "pi-desktop-notify-on-complete",
  chatDrafts: "pi-chat-drafts-v1",
  diffViewMode: "pi-diff-view-mode",
  /** Thinking in a turn's working steps: "show", or hidden (anything else). */
  processThinking: "pi-web:process-thinking",
  /** Tasks page layout: "calendar" or the list (anything else). */
  tasksMode: "pi-web:tasks-mode",
  /** Tasks calendar range: "week" or "month". */
  tasksCalendarView: "pi-web:tasks-calendar-view",
  /** Tasks calendar filter: project keys and `type:*` keys switched off. */
  tasksCalendarHidden: "pi-web:tasks-calendar-hidden",
  /** Last open session / cwd / file tabs for desktop cold-start restore. */
  workspace: "pi-workspace-v1",
} as const;

export type AppPrefKey = (typeof APP_PREF_KEYS)[keyof typeof APP_PREF_KEYS];
const partitioned = new Set<AppPrefKey>([
  APP_PREF_KEYS.workspace, APP_PREF_KEYS.chatDrafts, APP_PREF_KEYS.unreadSessionIds,
  APP_PREF_KEYS.archivedProjects, APP_PREF_KEYS.archivedChats, APP_PREF_KEYS.archivedSessions,
  APP_PREF_KEYS.collapsedProjects, APP_PREF_KEYS.expandedProjects, APP_PREF_KEYS.collapsedChats,
  APP_PREF_KEYS.expandedSubagentRows, APP_PREF_KEYS.collapsedProjectsSection,
  APP_PREF_KEYS.collapsedPinnedProjectsSection, APP_PREF_KEYS.chatSessionPages,
  APP_PREF_KEYS.pinnedChats, APP_PREF_KEYS.pinnedProjects, APP_PREF_KEYS.pinnedSessions,
  APP_PREF_KEYS.tasksCalendarHidden, APP_PREF_KEYS.archiveExpanded,
]);
const storageKey = (key: AppPrefKey) => partitioned.has(key) ? scopedKey(key) : key;

const writes = new Set<(key: AppPrefKey, value: string) => void>();
const remoteListeners = new Set<(key: AppPrefKey) => void>();
const remoteValues = new Map<AppPrefKey, string>();

export function onPrefWrite(listener: (key: AppPrefKey, value: string) => void) {
  writes.add(listener);
  return () => { writes.delete(listener); };
}

export function onRemotePref(listener: (key: AppPrefKey) => void) {
  remoteListeners.add(listener);
  return () => { remoteListeners.delete(listener); };
}

// Keep an in-memory snapshot even if storage is blocked or another tab has
// already written the same value. Remote updates must never trigger a save.
export function applyRemotePref(key: AppPrefKey, value: string) {
  if (remoteValues.get(key) === value) return;
  remoteValues.set(key, value);
  try { window.localStorage.setItem(key, value); } catch { /* private mode */ }
  remoteListeners.forEach(listener => listener(key));
}

export function getPref(key: AppPrefKey): string | null {
  if (typeof window === "undefined") return null;
  if (remoteValues.has(key)) return remoteValues.get(key)!;
  try {
    return window.localStorage.getItem(storageKey(key));
  } catch {
    return null;
  }
}

export function setPref(key: AppPrefKey, value: string): void {
  if (typeof window === "undefined") return;
  if (remoteValues.has(key)) remoteValues.set(key, value);
  try {
    window.localStorage.setItem(storageKey(key), value);
  } catch {
    // private mode / quota
  }
  writes.forEach(listener => listener(key, value));
}

export function removePref(key: AppPrefKey): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey(key));
  } catch {
    // ignore
  }
}

export function getPrefBool(key: AppPrefKey, fallback: boolean): boolean {
  const raw = getPref(key);
  if (raw === null) return fallback;
  return raw === "true";
}

export function setPrefBool(key: AppPrefKey, value: boolean): void {
  setPref(key, String(value));
}

export function getPrefJson<T>(key: AppPrefKey): T | null {
  const raw = getPref(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setPrefJson(key: AppPrefKey, value: unknown): void {
  try {
    setPref(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}
