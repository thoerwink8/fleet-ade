import { describe, expect, it } from "vite-plus/test";

import { createWindowControlConsent } from "../shortcuts/windowControlConsent";
import { resolveWindowControlIndicator } from "./WindowControlIndicator.logic";

describe("window control indicator", () => {
  it("shows while the window allows control and disappears once it is closed", () => {
    const consent = createWindowControlConsent(false, undefined);
    expect(resolveWindowControlIndicator(consent.allowed)).toBeNull();
    consent.toggle();
    expect(resolveWindowControlIndicator(consent.allowed)).toEqual({
      message: "命令行可控制此窗口",
      actionLabel: "关闭控制",
    });
    consent.toggle();
    expect(resolveWindowControlIndicator(consent.allowed)).toBeNull();
  });
});
