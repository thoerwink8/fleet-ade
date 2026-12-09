import { expect } from "e2e";

import { test } from "./t3.ts";

// Runs in the page, which is why it is a string: the scripts project has no DOM types. Answers
// the text on screen that sits under the card, so it is empty when the card clears the content.
const TEXT_UNDER_CARD = `(async () => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const card = document.querySelector("section[aria-label='其他会话在等你']");
  const box = card && card.getBoundingClientRect();
  if (!card || !box) return ["no card"];
  const hits = [];
  const walker = document.createTreeWalker(document.querySelector("main") || document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!element || !node.textContent.trim() || card.contains(element)) continue;
    if (element.closest("[data-chat-composer-overlay]")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      const overlaps =
        rect.width > 0 && rect.left < box.right && rect.right > box.left &&
        rect.top < box.bottom && rect.bottom > box.top;
      if (overlaps && getComputedStyle(element).visibility !== "hidden")
        hits.push(node.textContent.trim().slice(0, 40));
    }
  }
  return hits;
})()`;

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
  const card = screen.getByRole("region", "其他会话在等你");
  await expect(card).toBeVisible();

  const underCard: Record<string, unknown> = {};
  for (const [label, width, height] of [
    ["desktop", 1440, 900],
    ["tablet", 820, 1180],
    ["phone", 390, 844],
  ] as const) {
    await browser.setViewport({ width, height });
    await expect(card).toBeVisible();
    underCard[label] = await browser.evaluate(TEXT_UNDER_CARD);
    await app.screenshot(label);
  }
  // Judged after all three widths, so a failing run still leaves a capture of each.
  expect(underCard, "text under the card, by width").toEqual({
    desktop: [],
    tablet: [],
    phone: [],
  });
});
