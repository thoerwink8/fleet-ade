import { cdp } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import "./useTheme";

async function emulateSystemAppearance(value: "light" | "dark" | null) {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: value ? [{ name: "prefers-color-scheme", value }] : [],
  });
}

describe("system appearance listener", () => {
  // No component subscribes here, like a page with no hook consumer (the empty home
  // page): the listener is registered when the module loads, not on first subscriber.
  it("flips <html> when the system appearance changes with no subscriber", async () => {
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, "system");
    await emulateSystemAppearance("light");
    await using _restore = {
      async [Symbol.asyncDispose]() {
        window.localStorage.removeItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
        await emulateSystemAppearance(null);
      },
    };

    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });
    await emulateSystemAppearance("dark");
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(true);
    });
    await emulateSystemAppearance("light");
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });
  });
});
