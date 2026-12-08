import { describe, expect, it } from "vite-plus/test";

import {
  QUOTE_REPLY_MAX_CHARS,
  QUOTE_TRUNCATED_NOTE,
  createQuoteReply,
  planQuotedSend,
  prefixQuoteReply,
  quoteReplyBlock,
  quoteReplyPreview,
  restoreStashedQuote,
  splitCarriedQuote,
} from "./quoteReply.logic";
const quoteLine = (line: string) => "> " + line;

describe("quote replies", () => {
  it("quotes the first lines and puts the block in front of the message", () => {
    const quote = createQuoteReply(
      "message-1",
      "  \u7b2c\u4e00\u884c\n\n\u7b2c\u4e8c\u884c\n\u7b2c\u4e09\u884c  ",
    );
    expect(quote).toEqual({
      id: "message-1",
      text: "\u7b2c\u4e00\u884c\n\n\u7b2c\u4e8c\u884c\n\u7b2c\u4e09\u884c",
    });
    expect(quoteReplyPreview(quote!.text)).toBe("\u7b2c\u4e00\u884c\n\u7b2c\u4e8c\u884c");
    expect(prefixQuoteReply(quote, "\u8fd9\u91cc\u6539\u4e00\u4e0b")).toBe(
      "> \u7b2c\u4e00\u884c\n> \n> \u7b2c\u4e8c\u884c\n> \u7b2c\u4e09\u884c\n\n\u8fd9\u91cc\u6539\u4e00\u4e0b",
    );
  });

  it("cuts a long quote, names the cut, and keeps a trailing emoji whole", () => {
    const body = "\u7532".repeat(QUOTE_REPLY_MAX_CHARS - 1) + "\u{1f642}\u5c3e";
    const quote = createQuoteReply("message-2", body);
    expect(quote?.truncated).toBe(true);
    expect(quote!.text.length).toBeLessThanOrEqual(QUOTE_REPLY_MAX_CHARS);
    expect(quote!.text.endsWith("\u{1f642}") || !quote!.text.includes("\u{1f642}")).toBe(true);
    expect(quote!.text).not.toMatch(/[\uD800-\uDBFF]$/);
    const block = quote!.text.split("\n").map(quoteLine).join("\n");
    expect(quoteReplyBlock(quote!)).toBe(block + "\n> " + QUOTE_TRUNCATED_NOTE);
  });

  it("quotes nothing when the message has no text", () => {
    expect(createQuoteReply("message-3", "  \n  ")).toBeNull();
    expect(prefixQuoteReply(null, "\u539f\u6587")).toBe("\u539f\u6587");
  });

  it("round-trips a sent quote back out of the message", () => {
    const quote = createQuoteReply("message-4", "\u7ed3\u8bba\u5728\u8fd9\u91cc");
    const sent = prefixQuoteReply(quote, "\u6539\u8fd9\u4e00\u6bb5");
    expect(splitCarriedQuote(sent)).toEqual({
      quote: { id: "carried", text: "\u7ed3\u8bba\u5728\u8fd9\u91cc" },
      text: "\u6539\u8fd9\u4e00\u6bb5",
    });

    const cut = createQuoteReply("message-5", "\u4e59".repeat(QUOTE_REPLY_MAX_CHARS + 20));
    expect(splitCarriedQuote(prefixQuoteReply(cut, "")).quote).toEqual(
      cut && { ...cut, id: "carried" },
    );

    // A block the user typed in the standard form is indistinguishable from one this module
    // wrote, so it comes back as a quote. The text is not lost either way.
    expect(splitCarriedQuote("> foo\n> bar\n\nmy text")).toEqual({
      quote: { id: "carried", text: "foo\nbar" },
      text: "my text",
    });
    expect(splitCarriedQuote("\u6ca1\u6709\u5f15\u7528").text).toBe("\u6ca1\u6709\u5f15\u7528");
  });

  it("leaves a hand-written quote block that is too long to store as part of the message", () => {
    const typed = `> ${"x".repeat(600)}\n\n\u6b63\u6587`;
    expect(splitCarriedQuote(typed)).toEqual({ quote: null, text: typed });
  });

  it("restores a stashed quote above the input, or into the text when one is already pinned", () => {
    const stashed = createQuoteReply("message-6", "暂存的引用")!;
    const pinned = createQuoteReply("message-7", "已有的引用")!;
    expect(restoreStashedQuote(stashed, null, "正文")).toEqual({
      pin: stashed,
      text: "正文",
    });
    expect(restoreStashedQuote(stashed, pinned, "正文")).toEqual({
      pin: null,
      text: "> 暂存的引用\n\n正文",
    });
    expect(restoreStashedQuote(null, pinned, "正文")).toEqual({
      pin: null,
      text: "正文",
    });
  });

  it("sends a slash command bare and keeps the quote for the next message", () => {
    const quote = createQuoteReply("message-5", "结论在这里")!;
    expect(planQuotedSend(quote, "/compact")).toEqual({ text: "/compact", keepQuote: quote });
    expect(planQuotedSend(quote, "  /review focus on tests")).toEqual({
      text: "  /review focus on tests",
      keepQuote: quote,
    });
    // Not a command: a path, or a slash later in the text, gets the quote block.
    expect(planQuotedSend(quote, "/usr/bin 怎么了")).toEqual({
      text: prefixQuoteReply(quote, "/usr/bin 怎么了"),
      keepQuote: null,
    });
    expect(planQuotedSend(quote, "看看 /compact")).toEqual({
      text: prefixQuoteReply(quote, "看看 /compact"),
      keepQuote: null,
    });
    expect(planQuotedSend(null, "/compact")).toEqual({ text: "/compact", keepQuote: null });
  });
});
