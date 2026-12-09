import { describe, expect, it, vi } from "vite-plus/test";

import indexHtml from "../index.html?raw";
import { readAppearanceModePreference } from "./hooks/useTheme";
import {
  resolveThemeAppearance,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
} from "./themePalette";

const THEME_STORAGE_KEY = "t3code:theme";

const bootScript = (() => {
  const match = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
  if (!match?.[1]) throw new Error("Could not find the inline boot script in index.html");
  return match[1];
})();

type BootResult = {
  isDark: boolean;
  theme: string | undefined;
  backgroundColor: string;
  metaContent: string | null;
};

function runBootScript(options: {
  storage?: Record<string, string>;
  storageThrows?: boolean;
  prefersDark: boolean;
}): BootResult {
  const classes = new Set<string>();
  const meta = {
    content: null as string | null,
    setAttribute(_name: string, value: string) {
      this.content = value;
    },
  };
  const documentElement = {
    dataset: {} as Record<string, string | undefined>,
    classList: {
      add: (name: string) => void classes.add(name),
      remove: (name: string) => void classes.delete(name),
      toggle: (name: string, force?: boolean) => {
        const next = force ?? !classes.has(name);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
    },
    style: {
      backgroundColor: "",
    },
  };
  const fakeDocument = {
    documentElement,
    querySelectorAll: (selector: string) => (selector === 'meta[name="theme-color"]' ? [meta] : []),
  };
  const fakeWindow = {
    localStorage: {
      getItem: (key: string): string | null => {
        if (options.storageThrows) throw new Error("storage blocked");
        return options.storage?.[key] ?? null;
      },
    },
    matchMedia: () => ({ matches: options.prefersDark }),
  };

  new Function("window", "document", bootScript)(fakeWindow, fakeDocument);

  return {
    isDark: classes.has("dark"),
    theme: documentElement.dataset.theme,
    backgroundColor: documentElement.style.backgroundColor,
    metaContent: meta.content,
  };
}

function runtimeResolvedAppearance(
  storage: Record<string, string>,
  prefersDark: boolean,
): "light" | "dark" {
  vi.stubGlobal("window", {
    localStorage: { getItem: (key: string) => storage[key] ?? null },
    matchMedia: () => ({ matches: prefersDark }),
  });
  try {
    return resolveThemeAppearance(readAppearanceModePreference(), prefersDark);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("index.html boot script", () => {
  const parityCases: ReadonlyArray<{
    name: string;
    storage: Record<string, string>;
    prefersDark: boolean;
    expected: "light" | "dark";
  }> = [
    { name: "no stored preference on a dark OS", storage: {}, prefersDark: true, expected: "dark" },
    {
      name: "no stored preference on a light OS",
      storage: {},
      prefersDark: false,
      expected: "light",
    },
    {
      name: "a stored Grove with follow-system on follows a dark OS",
      storage: { [THEME_STORAGE_KEY]: "grove", [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "true" },
      prefersDark: true,
      expected: "dark",
    },
    {
      name: "a stored Ember keeps the explicit dark mode saved beside it",
      storage: {
        [THEME_STORAGE_KEY]: "ember",
        [THEME_APPEARANCE_MODE_STORAGE_KEY]: "dark",
        [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "false",
      },
      prefersDark: false,
      expected: "dark",
    },
    {
      name: "a stored Ember with follow-system off and no saved mode reads as light",
      storage: { [THEME_STORAGE_KEY]: "ember", [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "false" },
      prefersDark: true,
      expected: "light",
    },
    ...["grove", "ember", "t3-grove", "t3-ember", "t3-chat", "ocean", "aurora:dark"].map(
      (removed) => ({
        name: `a removed theme id (${removed}) with nothing else stored follows the system`,
        storage: { [THEME_STORAGE_KEY]: removed },
        prefersDark: true,
        expected: "dark" as const,
      }),
    ),
    {
      name: "a corrupted follow-system value falls back to inference",
      storage: { [THEME_STORAGE_KEY]: "system", [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "1" },
      prefersDark: true,
      expected: "dark",
    },
    {
      name: "follow-system off keeps an explicit light preference on a dark OS",
      storage: { [THEME_STORAGE_KEY]: "light", [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "false" },
      prefersDark: true,
      expected: "light",
    },
    {
      name: "a bare dark preference stays dark on a light OS",
      storage: { [THEME_STORAGE_KEY]: "dark" },
      prefersDark: false,
      expected: "dark",
    },
    {
      name: "follow-system off keeps a bare dark preference on a light OS",
      storage: { [THEME_STORAGE_KEY]: "dark", [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: "false" },
      prefersDark: false,
      expected: "dark",
    },
  ];

  it.each(parityCases)(
    "matches the runtime appearance: $name",
    ({ storage, prefersDark, expected }) => {
      const boot = runBootScript({ storage, prefersDark });
      const resolved = runtimeResolvedAppearance(storage, prefersDark);
      expect(resolved).toBe(expected);
      expect(boot.isDark).toBe(resolved === "dark");
      expect(boot.theme).toBe(resolved);
    },
  );

  it("paints the default splash for a removed theme id, ignoring old custom data", () => {
    for (const removed of ["grove", "ember", "t3-chat", "ocean", "iris", "aurora"]) {
      const boot = runBootScript({
        storage: {
          [THEME_STORAGE_KEY]: removed,
          [THEME_APPEARANCE_MODE_STORAGE_KEY]: "dark",
          "t3code:themes:v1": JSON.stringify([
            { id: "aurora", label: "Aurora", appearance: "dark", colors: { canvas: "#101827" } },
          ]),
          "t3code:theme-halves:v1": JSON.stringify({ dark: "aurora" }),
        },
        prefersDark: false,
      });
      expect(boot.isDark).toBe(true);
      expect(boot.theme).toBe("dark");
      expect(boot.backgroundColor).toBe("#18181b");
      expect(boot.metaContent).toBe("#18181b");
    }
  });

  it("follows the OS appearance when storage is unavailable", () => {
    const light = runBootScript({ storageThrows: true, prefersDark: false });
    expect(light.isDark).toBe(false);
    expect(light.theme).toBe("light");

    const dark = runBootScript({ storageThrows: true, prefersDark: true });
    expect(dark.isDark).toBe(true);
    expect(dark.theme).toBe("dark");
  });

  it("paints #18181b dark and #ffffff light initial boot shell rules matching --fa-bg without the old T3 icon", () => {
    expect(bootScript).toContain('DARK_BACKGROUND = "#18181b"');
    expect(indexHtml).toContain("background: var(--app-chrome-background, #ffffff);");
    expect(indexHtml).toContain("background: var(--app-chrome-background, #18181b);");
    expect(indexHtml).toContain("color: var(--contrast-foreground, #1b1b1f);");
    expect(indexHtml).toContain("color: var(--contrast-foreground, #ececee);");
    expect(indexHtml).not.toContain('id="boot-shell-logo"');
    const light = runBootScript({ storage: {}, prefersDark: false });
    expect(light.backgroundColor).toBe("#ffffff");
    expect(light.metaContent).toBe("#ffffff");
    const dark = runBootScript({ storage: {}, prefersDark: true });
    expect(dark.backgroundColor).toBe("#18181b");
    expect(dark.metaContent).toBe("#18181b");
  });

  it("shows the brand and a static Chinese status from the first paint, with no animation", () => {
    expect(indexHtml).toMatch(/<span id="boot-brand">Fleet ADE<\/span>/);
    expect(indexHtml).toMatch(/<span id="boot-status">正在启动，请稍候…<\/span>/);
    expect(indexHtml).not.toContain("正在连接…");
    // Nothing to repaint while waiting: no keyframes, no animation, no delayed fade-in.
    expect(indexHtml).not.toMatch(/@keyframes|animation\s*:|animation-/);
    expect(indexHtml).not.toMatch(/#boot-loading\s*\{[^}]*opacity:\s*0\s*;/);
  });
});
