import { expect } from "e2e";

import { test } from "./t3.ts";

test("A phone opening the app right after pairing lands on a draft it can type in", async ({
  t3,
  app,
  screen,
  browser,
}) => {
  await t3.project("demo");
  await browser.setViewport({ width: 390, height: 844 });
  await t3.open("/");

  // A phone sends `/` straight to a new draft; the draft page renders the chat view.
  await expect(browser).toHaveURL(/\/draft\//);
  // Unwarmed, the chat view compiles on this first open and the page sits on its skeleton for
  // 8 s or more; warmed it shows within a second. Five seconds is where a person calls it stuck.
  await expect(screen.getByRole("textbox", /发消息/)).toBeVisible({ timeout: 5_000 });
  await app.screenshot("draft");
});
