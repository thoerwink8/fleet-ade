import { expect } from "e2e";

import { test } from "./t3.ts";

test("Paste and send failures anchor to the composer instead of floating toasts", async ({
  t3,
  app,
  screen,
  browser,
}) => {
  const project = await t3.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
  const questionThread = await t3.thread({
    project,
    title: "Pending question",
    messages: ["Pick an option"],
    model: "question",
  });
  await t3.open(questionThread);

  // A question thread with a custom-answer composer cannot stage attachment files for it: an
  // oversized paste cannot fold into a file and fails in place.
  const questionComposer = screen.getByRole("textbox", /发消息/);
  await expect(questionComposer).toBeVisible();
  // The paste only fails once the question is pending; the composer exists before it arrives.
  await expect(screen.getByRole("button", /Strict schemas/)).toBeVisible();
  // Runs in the page, which is why it is a string: the scripts project has no DOM types.
  await browser.evaluate(
    `(() => {
      const region = document.querySelector('[aria-label="消息输入框"]');
      const editor = region && region.querySelector('[role="textbox"]');
      if (!editor) throw new Error("composer editor missing");
      const data = new DataTransfer();
      data.setData("text/plain", "x".repeat(130000));
      let event;
      try {
        event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      } catch {
        event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: data });
      }
      editor.dispatchEvent(event);
    })()`,
  );

  // The failure is the same on base and head; only its surface differs, so wait for the text
  // wherever it renders, capture both widths, then assert it is anchored to the composer.
  await expect(browser.locator("text=粘贴的文字对这条消息来说太长了").first()).toBeVisible();
  await app.screenshot("paste-failure-wide");
  await browser.setViewport({ width: 390, height: 844 });
  await app.screenshot("paste-failure-narrow");
  await browser.setViewport({ width: 1280, height: 800 });
  const pasteBanner = browser.locator(
    '[data-slot="composer-banner"]:has-text("粘贴的文字对这条消息来说太长了")',
  );

  // `/side` before the first message cannot start a side chat: the send is blocked in place.
  await screen.getByRole("button", "新建会话").tap();
  const draftComposer = screen.getByRole("textbox", /发消息/);
  await expect(draftComposer).toBeVisible();
  await draftComposer.fill("/side 侧聊测试");
  await screen.getByRole("button", "发送消息").tap();

  const sendBanner = browser.locator('[data-slot="composer-banner"]:has-text("侧聊未开始")');
  await expect(browser.locator("text=侧聊未开始").first()).toBeVisible();
  await app.screenshot("send-blocked-wide");
  await browser.setViewport({ width: 390, height: 844 });
  await app.screenshot("send-blocked-narrow");
  await browser.setViewport({ width: 1280, height: 800 });

  // Assertions stay after every capture so the base run reaches its floating-toast screenshots.
  // The send banner is asserted while its draft composer is still open; the paste failure is
  // scoped to the question thread's composer, so assert it after navigating back to that thread.
  await expect(sendBanner).toBeVisible();
  await t3.open(questionThread);
  await expect(pasteBanner).toBeVisible();
});
