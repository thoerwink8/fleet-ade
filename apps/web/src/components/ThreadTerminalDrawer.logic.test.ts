import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_THREAD_TERMINAL_HEIGHT } from "../types";
import {
  clampDrawerHeight,
  MIN_DRAWER_HEIGHT,
  resolveTerminalDrawerMaxHeight,
} from "./ThreadTerminalDrawer.logic";

describe("resolveTerminalDrawerMaxHeight", () => {
  it("caps at three quarters of the window, never below the minimum height", () => {
    expect(resolveTerminalDrawerMaxHeight({ viewportHeight: 1000 })).toBe(750);
    expect(resolveTerminalDrawerMaxHeight({ viewportHeight: 100 })).toBe(MIN_DRAWER_HEIGHT);
  });

  it("leaves room for the header and composer inside the chat column", () => {
    expect(
      resolveTerminalDrawerMaxHeight({
        viewportHeight: 1000,
        chatColumnHeight: 600,
        headerHeight: 50,
        composerHeight: 150,
      }),
    ).toBe(400);
    expect(
      resolveTerminalDrawerMaxHeight({
        viewportHeight: 1000,
        chatColumnHeight: 100,
        headerHeight: 50,
        composerHeight: 150,
      }),
    ).toBe(0);
  });
});

describe("clampDrawerHeight", () => {
  it("keeps a height inside the available range", () => {
    expect(clampDrawerHeight(320.4, 700)).toBe(320);
  });

  it("shrinks a saved height that no longer fits the window", () => {
    expect(clampDrawerHeight(900, 500)).toBe(500);
  });

  it("raises a height below the minimum", () => {
    expect(clampDrawerHeight(50, 700)).toBe(MIN_DRAWER_HEIGHT);
  });

  it("lets the maximum win when the column is shorter than the minimum, so the composer stays visible", () => {
    expect(clampDrawerHeight(400, 120)).toBe(120);
  });

  it("falls back to the default height for a non-finite value", () => {
    expect(clampDrawerHeight(Number.NaN, 700)).toBe(DEFAULT_THREAD_TERMINAL_HEIGHT);
    expect(clampDrawerHeight(Infinity, 700)).toBe(DEFAULT_THREAD_TERMINAL_HEIGHT);
  });
});
