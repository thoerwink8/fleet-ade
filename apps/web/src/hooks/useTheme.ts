import type { DesktopBridge } from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import {
  applyContextChipTheme,
  resolveThemeAppearance,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  type ThemeAppearance,
  type ThemePreferenceMode,
} from "../themePalette";

type ThemeSnapshot = {
  resolvedTheme: ThemeAppearance;
  systemDark: boolean;
  appearanceMode: ThemePreferenceMode;
};

type DesktopThemeBridge = Pick<DesktopBridge, "setTheme">;

/** Older builds wrote light, dark, or a palette id here. It is only read, never written. */
const LEGACY_THEME_STORAGE_KEY = "t3code:theme";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";
const DEFAULT_THEME_SNAPSHOT: ThemeSnapshot = {
  resolvedTheme: "light",
  systemDark: false,
  appearanceMode: "system",
};

const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

export class ThemeStorageError extends Schema.TaggedError<ThemeStorageError>()(
  "ThemeStorageError",
  {
    operation: Schema.Literal("write"),
    storageKey: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `无法对外观偏好项 ${this.storageKey} 执行 ${this.operation}。`;
  }
}

const isThemeStorageError = Schema.is(ThemeStorageError);

export class DesktopThemeSyncError extends Schema.TaggedError<DesktopThemeSyncError>()(
  "DesktopThemeSyncError",
  {
    appearanceMode: Schema.Literals(["light", "dark", "system"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `无法把${this.appearanceMode}外观同步到桌面外壳。`;
  }
}

const isDesktopThemeSyncError = Schema.is(DesktopThemeSyncError);

let listeners: Array<() => void> = [];
let lastSnapshot: ThemeSnapshot | null = null;
let snapshotStale = true;
let lastDesktopTheme: ThemePreferenceMode | null = null;
let lastAppliedTheme: Omit<ThemeSnapshot, "resolvedTheme"> | null = null;

function emitChange() {
  snapshotStale = true;
  for (const listener of listeners) listener();
}

function getSystemDark() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MEDIA_QUERY).matches
  );
}

function isThemePreferenceMode(value: string | null): value is ThemePreferenceMode {
  return value === "light" || value === "dark" || value === "system";
}

/** The legacy light or dark value, or null when it holds a palette id, system, or nothing. */
function readLegacyThemeMode(): "light" | "dark" | null {
  try {
    const raw = window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

/** A removed palette id (Grove, Ember) reads as no choice, so the appearance follows the system. */
export function readAppearanceModePreference(): ThemePreferenceMode {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT.appearanceMode;
  try {
    const raw = window.localStorage.getItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
    if (isThemePreferenceMode(raw)) return raw;
  } catch {}
  let followSystem: string | null = null;
  try {
    followSystem = window.localStorage.getItem(THEME_FOLLOW_SYSTEM_STORAGE_KEY);
  } catch {}
  if (followSystem === "true") return "system";
  const legacyMode = readLegacyThemeMode();
  if (followSystem === "false") return legacyMode ?? "light";
  return legacyMode ?? "system";
}

function writeAppearanceModePreference(appearanceMode: ThemePreferenceMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, appearanceMode);
  } catch (cause) {
    throw new ThemeStorageError({
      operation: "write",
      storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
      cause,
    });
  }
}

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const surfaceColor = normalizeThemeColor(
    getComputedStyle(resolveBrowserChromeSurface()).backgroundColor,
  );
  const fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  const backgroundColor = surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  const themeColorMetas = document.querySelectorAll<HTMLMetaElement>(
    `meta[name="${THEME_COLOR_META_NAME}"]`,
  );
  if (themeColorMetas.length === 0) {
    ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
    return;
  }
  for (const element of themeColorMetas) {
    element.setAttribute("content", backgroundColor);
  }
}

function applyTheme({ suppressTransitions = false } = {}) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const appearanceMode = readAppearanceModePreference();
  const systemDark = appearanceMode === "system" ? getSystemDark() : false;
  if (
    lastAppliedTheme?.systemDark === systemDark &&
    lastAppliedTheme.appearanceMode === appearanceMode
  ) {
    syncDesktopTheme(appearanceMode);
    return;
  }

  if (suppressTransitions) {
    document.documentElement.classList.add("no-transitions");
  }
  const resolvedAppearance = resolveThemeAppearance(appearanceMode, systemDark);
  applyContextChipTheme(resolvedAppearance);
  // fleet-design's token sheet swaps its --fa-* variables on html[data-theme].
  document.documentElement.dataset.theme = resolvedAppearance;
  document.documentElement.classList.toggle("dark", resolvedAppearance === "dark");
  lastAppliedTheme = { systemDark, appearanceMode };
  syncBrowserChromeTheme();
  syncDesktopTheme(appearanceMode);
  if (suppressTransitions) {
    // Force a reflow so the no-transitions class takes effect before removal
    void document.documentElement.offsetHeight;
    requestAnimationFrame(() => {
      document.documentElement.classList.remove("no-transitions");
    });
  }
}

async function syncDesktopThemePreference(
  bridge: DesktopThemeBridge,
  appearanceMode: ThemePreferenceMode,
): Promise<void> {
  try {
    await bridge.setTheme(appearanceMode);
  } catch (cause) {
    throw new DesktopThemeSyncError({ appearanceMode, cause });
  }
}

function syncDesktopTheme(appearanceMode: ThemePreferenceMode) {
  if (typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  if (!bridge || typeof bridge.setTheme !== "function" || lastDesktopTheme === appearanceMode) {
    return;
  }

  lastDesktopTheme = appearanceMode;
  void syncDesktopThemePreference(bridge, appearanceMode).catch((cause: unknown) => {
    const error = isDesktopThemeSyncError(cause)
      ? cause
      : new DesktopThemeSyncError({ appearanceMode, cause });
    console.error(error.message, {
      appearanceMode: error.appearanceMode,
      ...safeErrorLogAttributes(error),
    });
    if (lastDesktopTheme === appearanceMode) {
      lastDesktopTheme = null;
    }
  });
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  applyTheme();
}

function getSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return DEFAULT_THEME_SNAPSHOT;
  // Cache localStorage reads until signalled; useTheme calls this every render.
  if (!snapshotStale && lastSnapshot) return lastSnapshot;
  snapshotStale = false;
  const appearanceMode = readAppearanceModePreference();
  const systemDark = appearanceMode === "system" ? getSystemDark() : false;
  const resolvedTheme = resolveThemeAppearance(appearanceMode, systemDark);
  if (
    lastSnapshot &&
    lastSnapshot.resolvedTheme === resolvedTheme &&
    lastSnapshot.systemDark === systemDark &&
    lastSnapshot.appearanceMode === appearanceMode
  ) {
    return lastSnapshot;
  }

  lastSnapshot = { resolvedTheme, systemDark, appearanceMode };
  return lastSnapshot;
}

function getServerSnapshot() {
  return DEFAULT_THEME_SNAPSHOT;
}

function handleSystemAppearanceChange() {
  if (readAppearanceModePreference() === "system") {
    applyTheme({ suppressTransitions: true });
  }
  emitChange();
}

function handleStorageChange(e: StorageEvent) {
  if (
    e.key === LEGACY_THEME_STORAGE_KEY ||
    e.key === THEME_FOLLOW_SYSTEM_STORAGE_KEY ||
    e.key === THEME_APPEARANCE_MODE_STORAGE_KEY ||
    e.key === null
  ) {
    applyTheme({ suppressTransitions: true });
    emitChange();
  }
}

let removeWindowListeners: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  if (!removeWindowListeners) {
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
    mq?.addEventListener("change", handleSystemAppearanceChange);
    window.addEventListener("storage", handleStorageChange);
    removeWindowListeners = () => {
      mq?.removeEventListener("change", handleSystemAppearanceChange);
      window.removeEventListener("storage", handleStorageChange);
    };
  }

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    if (listeners.length === 0) {
      removeWindowListeners?.();
      removeWindowListeners = null;
    }
  };
}

/** For shortcuts and other handlers outside React that read the theme at event time. */
export function getThemeSnapshot(): ThemeSnapshot {
  return getSnapshot();
}

/** For code outside React (worker pools) that follows the rendered appearance. */
export function subscribeRenderedAppearance(listener: () => void): () => void {
  return subscribe(listener);
}

export function getRenderedAppearance(): ThemeAppearance {
  return getSnapshot().resolvedTheme;
}

export function useRenderedAppearance() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot).resolvedTheme;
}

export function setAppearanceMode(nextAppearanceMode: ThemePreferenceMode): boolean {
  if (typeof window === "undefined") return false;
  try {
    writeAppearanceModePreference(nextAppearanceMode);
  } catch (cause) {
    const error = isThemeStorageError(cause)
      ? cause
      : new ThemeStorageError({
          operation: "write",
          storageKey: THEME_APPEARANCE_MODE_STORAGE_KEY,
          cause,
        });
    console.error(error.message, {
      operation: error.operation,
      storageKey: error.storageKey,
      ...safeErrorLogAttributes(error),
    });
    return false;
  }
  applyTheme({ suppressTransitions: true });
  emitChange();
  return true;
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return {
    setAppearanceMode,
    appearanceMode: snapshot.appearanceMode,
    resolvedTheme: snapshot.resolvedTheme,
  } as const;
}
