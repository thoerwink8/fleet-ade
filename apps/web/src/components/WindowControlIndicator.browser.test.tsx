import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { windowControlConsent } from "../shortcuts/windowControlConsent";
import { WindowControlIndicator } from "./WindowControlIndicator";

describe("WindowControlIndicator", () => {
  it.each([1280, 390])("sits inside the viewport at %ipx and closes control", async (width) => {
    await page.viewport(width, 800);
    if (windowControlConsent.allowed) windowControlConsent.toggle();
    await using screen = await render(<WindowControlIndicator />);
    expect(document.querySelector('[data-testid="window-control-indicator"]')).toBeNull();

    windowControlConsent.toggle();
    await expect.element(screen.getByText("命令行可控制此窗口")).toBeVisible();
    const button = screen.getByRole("button", { name: "关闭控制" });
    const rect = button.element().getBoundingClientRect();
    expect(rect.height).toBe(28);
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.right).toBeLessThanOrEqual(width);
    expect(rect.bottom).toBeLessThanOrEqual(800);

    await button.click();
    expect(windowControlConsent.allowed).toBe(false);
    expect(document.querySelector('[data-testid="window-control-indicator"]')).toBeNull();
  });
});
