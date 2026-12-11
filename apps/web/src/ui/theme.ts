export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = Exclude<ThemePreference, "system">;
export const THEME_STORAGE_KEY = "footing-theme";

type ThemeStorage = { getItem(key: string): string | null };

/** Accepts only supported values; invalid or missing persisted data returns to system preference. */
export function themePreference(value: unknown): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

/** Resolves the selected preference without reading browser state. */
export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  return preference === "system" ? (systemPrefersDark ? "dark" : "light") : preference;
}

/** Reads persisted preference while keeping storage failures non-fatal. */
export function readThemePreference(storage: ThemeStorage | null | undefined): ThemePreference {
  try {
    return themePreference(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}
