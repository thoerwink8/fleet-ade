import { describe, expect, it } from "vite-plus/test";

import { readStoredPanelSize } from "./panelSize.logic";

describe("readStoredPanelSize", () => {
  it("keeps positive finite numbers", () => {
    expect(readStoredPanelSize(320)).toBe(320);
    expect(readStoredPanelSize(0.5)).toBe(0.5);
  });

  it.each([0, -1, -320, Number.NaN, Infinity, -Infinity, "320", null, undefined, {}, [320], true])(
    "rejects %j",
    (value) => {
      expect(readStoredPanelSize(value)).toBeNull();
    },
  );
});
