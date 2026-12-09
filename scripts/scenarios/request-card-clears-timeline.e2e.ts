import { expect } from "e2e";

import { test } from "./t3.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("A question card from another session stays clear of the open session's content", async ({
  t3,
  app,
  browser,
  screen,
}) => {
  const project = await t3.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
  // This one stops on a question and waits for an answer.
  await t3.thread({ project, title: "Waiting", messages: ["go"], model: "question" });
  const open = await t3.thread({ project, title: "Showcase", messages: ["go"], model: "showcase" });
  await t3.open(open);
  await expect(screen.getByText("This turn is a replay.", { exact: false })).toBeVisible();
  await expect(screen.getByRole("region", "其他会话在等你")).toBeVisible();

  const underCard: Record<string, string[]> = {};
  for (const [label, width, height] of [
    ["desktop", 1440, 900],
    ["tablet", 820, 1180],
    ["phone", 390, 844],
  ] as const) {
    await browser.setViewport({ width, height });
    await wait(1_500);
    await app.screenshot(label);
    // Whatever the card covers must be nothing the person reads: no timeline text under it.
    const covered = await browser.evaluate(() => {
      const card = document.querySelector("section[aria-label='其他会话在等你']");
      const box = card?.getBoundingClientRect();
      if (!box) return ["no card"];
      const hits: string[] = [];
      const walker = document.createTreeWalker(
        document.querySelector("main") ?? document.body,
        NodeFilter.SHOW_TEXT,
      );
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement;
        if (!element || !node.textContent?.trim() || card?.contains(element)) continue;
        if (element.closest("[data-chat-composer-overlay]")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          const overlaps =
            rect.width > 0 &&
            rect.left < box.right &&
            rect.right > box.left &&
            rect.top < box.bottom &&
            rect.bottom > box.top;
          if (overlaps && getComputedStyle(element).visibility !== "hidden")
            hits.push(node.textContent.trim().slice(0, 40));
        }
      }
      return hits;
    });
    underCard[label] = covered;
  }
  // Judged after all three widths, so a failing run still leaves a capture of each.
  expect(underCard, "text under the card, by width").toEqual({
    desktop: [],
    tablet: [],
    phone: [],
  });
});
