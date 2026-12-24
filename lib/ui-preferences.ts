import { APP_PREF_KEYS as keys } from "./app-prefs";
import { normalizePalette } from "./theme";

function palette(value: string) {
  try {
    const p = JSON.parse(value);
    return JSON.stringify(normalizePalette(p)) === value;
  } catch { return false; }
}

const oneOf = (...values: string[]) => (value: string) => values.includes(value);
const integer = (min: number, max: number) => (value: string) =>
  /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
const bool = oneOf("true", "false");
const rules = {
  [keys.locale]: oneOf("en", "zh-CN", "zh-TW"),
  [keys.theme]: oneOf("auto", "light", "dark"),
  [keys.lightPalette]: palette,
  [keys.darkPalette]: palette,
  [keys.chatWidth]: integer(640, 2000),
  [keys.chatFontSize]: integer(12, 24),
  [keys.enterSendMode]: oneOf("enter", "ctrlEnter"),
  [keys.thinkingExpanded]: bool,
  [keys.soundEnabled]: bool,
  [keys.quoteSelectionEnabled]: bool,
  [keys.processThinking]: oneOf("show", "hide"),
  [keys.diffViewMode]: oneOf("unified", "split"),
};
export type SharedKey = keyof typeof rules;
export type Preferences = Partial<Record<SharedKey, string>>;
export const sharedKeys = Object.keys(rules) as SharedKey[];

export function allowed(key: string, value: unknown): key is SharedKey {
  return Object.hasOwn(rules, key) && typeof value === "string" && value.length <= 128 && rules[key as SharedKey](value);
}

export function preferences(input: unknown): Preferences {
  const result: Preferences = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (allowed(key, value)) result[key] = value;
    }
  }
  return result;
}
