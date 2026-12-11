import { describe, expect, test } from "bun:test";
import { readThemePreference, resolveTheme, themePreference } from "../src/ui/theme.ts";

describe("theme preference", () => {
  test("resolves system light and dark plus explicit overrides", () => {
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  test("accepts only supported stored values and falls back when storage fails", () => {
    expect(themePreference("light")).toBe("light");
    expect(themePreference("dark")).toBe("dark");
    expect(themePreference("unknown")).toBe("system");
    expect(readThemePreference({ getItem: () => "dark" })).toBe("dark");
    expect(readThemePreference({ getItem: () => null })).toBe("system");
    expect(
      readThemePreference({
        getItem: () => {
          throw new Error("storage disabled");
        },
      }),
    ).toBe("system");
  });
});
