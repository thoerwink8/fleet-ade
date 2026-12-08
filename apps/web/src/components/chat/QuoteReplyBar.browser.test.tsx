import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { applyThemePalette } from "~/themePalette";
import { render } from "../../../test/render";
import { createQuoteReply } from "./quoteReply.logic";
import { QuoteReplyBar, QuoteReplyButton } from "./QuoteReplyBar";

const QUOTE_TEXT =
  "这一段是被引用消息的原文，包含一个很长没有空格的英文token abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789 用来验证窄屏换行，第二行是结论。";

const shotDir = "../../../../../_tmp/ade-688";

function fixture(width: number) {
  const quote = createQuoteReply("message-1", QUOTE_TEXT)!;
  let cancelled = 0;
  return (
    <div
      data-testid="frame"
      className="flex flex-col overflow-hidden rounded-xl border border-border bg-background"
      style={{ width }}
    >
      <QuoteReplyBar quote={quote} onCancel={() => (cancelled += 1)} />
      <div className="flex items-center justify-end gap-2 px-3 py-2">
        <span className="text-xs text-muted-foreground">消息操作行</span>
        <QuoteReplyButton messageId="message-1" text={QUOTE_TEXT} onQuote={() => true} />
      </div>
    </div>
  );
}
it("does not offer quote reply when no callback is available", async () => {
  // This action has no links and does not need a router.
  await using screen = await render(<QuoteReplyButton messageId="message-1" text="quoted" />, {
    router: false,
  });
  await expect.element(screen.getByRole("button", { name: "引用回复" })).not.toBeInTheDocument();
});

it("keeps the preview and cancel button inside the strip at phone width", async () => {
  const root = document.documentElement;
  const hadDark = root.classList.contains("dark");
  const previousTheme = root.dataset.theme;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const measured: Record<string, unknown> = {};
  await using _restore = {
    [Symbol.asyncDispose]: async () => {
      root.classList.toggle("dark", hadDark);
      if (previousTheme === undefined) delete root.dataset.theme;
      else root.dataset.theme = previousTheme;
      applyThemePalette("system", hadDark ? "dark" : "light");
      await page.viewport(viewport.width, viewport.height);
    },
  };
  root.classList.remove("dark");
  applyThemePalette("light", "light");

  // No route links here, so the router would only slow the render.
  await using screen = await render(fixture(390), { router: false });

  for (const width of [390, 1024]) {
    await page.viewport(width, 700);
    const frame = screen.getByTestId("frame").element() as HTMLElement;
    frame.style.width = `${width}px`;
    const bar = frame.querySelector<HTMLElement>("[data-quote-reply-bar]")!;
    const preview = bar.children[1] as HTMLElement;
    const cancel = screen.getByRole("button", { name: "取消引用" }).element() as HTMLElement;
    const quote = screen.getByRole("button", { name: "引用回复" }).element() as HTMLElement;

    expect(bar.scrollWidth, `${width}px overflow`).toBeLessThanOrEqual(bar.clientWidth + 1);
    expect(preview.getBoundingClientRect().height).toBeGreaterThan(0);
    // Two lines at 16px plus rounding; more means the clamp broke.
    expect(preview.getBoundingClientRect().height, `${width}px clamp`).toBeLessThanOrEqual(33);
    if (width === 390) {
      expect(
        preview.getBoundingClientRect().height,
        "phone width wraps to two lines",
      ).toBeGreaterThanOrEqual(30);
    }
    const cancelRect = cancel.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    expect(cancelRect.right, `${width}px cancel inside`).toBeLessThanOrEqual(barRect.right + 1);
    expect(cancelRect.bottom).toBeLessThanOrEqual(barRect.bottom + 1);
    expect(quote.getBoundingClientRect().height).toBeGreaterThan(0);
    measured[`width${width}`] = {
      previewHeight: preview.getBoundingClientRect().height,
      previewLines: Math.round(preview.getBoundingClientRect().height / 16),
      cancelRight: Math.round(cancelRect.right),
      barRight: Math.round(barRect.right),
    };

    await page.screenshot({ element: frame, path: `${shotDir}/quote-strip-${width}.png` });
  }

  console.warn("quote-strip measurements " + JSON.stringify(measured));
});
