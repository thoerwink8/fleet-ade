import * as Schema from "effect/Schema";

/** How much of a quoted message rides along. The rest is named as cut, not sent. */
export const QUOTE_REPLY_MAX_CHARS = 500;
export const QUOTE_TRUNCATED_NOTE = "（已截断）";
const QUOTE_ID_MAX_CHARS = 256;

export const QuoteReply = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(QUOTE_ID_MAX_CHARS)),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(QUOTE_REPLY_MAX_CHARS)),
  /** Set once the text was already cut, so sending it again keeps the note without cutting twice. */
  truncated: Schema.optionalKey(Schema.Boolean),
});
const isStoredQuoteReply = Schema.is(QuoteReply);
export type QuoteReply = typeof QuoteReply.Type;

function cutAt(text: string, end: number): number {
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) return end - 1;
  return end;
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

/** The quote a message action stores. Empty text quotes nothing. */
export function createQuoteReply(id: string, text: string): QuoteReply | null {
  const body = normalize(text);
  const quoteId = id.trim().slice(0, QUOTE_ID_MAX_CHARS);
  if (!body || !quoteId) return null;
  if (body.length <= QUOTE_REPLY_MAX_CHARS) return { id: quoteId, text: body };
  return {
    id: quoteId,
    text: body.slice(0, cutAt(body, QUOTE_REPLY_MAX_CHARS)).trimEnd(),
    truncated: true,
  };
}

/** The one or two lines the bar shows. */
export function quoteReplyPreview(text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    lines.push(trimmed);
    if (lines.length === 2) break;
  }
  return lines.join("\n");
}

/** The markdown block prepended to the outgoing message. */
export function quoteReplyBlock(quote: QuoteReply): string {
  const lines = quote.text.split("\n").map((line) => `> ${line}`);
  if (quote.truncated === true) lines.push(`> ${QUOTE_TRUNCATED_NOTE}`);
  return lines.join("\n");
}

/** Puts the quote in front of the message. A quote with no text leaves the message alone. */
export function prefixQuoteReply(quote: QuoteReply | null, message: string): string {
  if (!quote || quote.text.trim().length === 0) return message;
  const block = quoteReplyBlock(quote);
  return message.length === 0 ? block : `${block}\n\n${message}`;
}

/**
 * Restoring a stashed quote. The input holds one quote, so when one is already pinned the
 * stashed quote goes into the restored text as a block instead of being dropped.
 */
export function restoreStashedQuote(
  stashed: QuoteReply | null,
  pinned: QuoteReply | null,
  text: string,
): { readonly pin: QuoteReply | null; readonly text: string } {
  if (!stashed) return { pin: null, text };
  if (pinned) return { pin: null, text: prefixQuoteReply(stashed, text) };
  return { pin: stashed, text };
}

const SLASH_COMMAND = /^\/[a-z][\w-]*(?:\s|$)/i;

/**
 * What a send carries. A slash command such as `/compact` only works at the start of the
 * message, so it goes out bare and the quote stays above the input for the next message.
 */
export function planQuotedSend(
  quote: QuoteReply | null,
  message: string,
): { readonly text: string; readonly keepQuote: QuoteReply | null } {
  if (quote && SLASH_COMMAND.test(message.trim())) return { text: message, keepQuote: quote };
  return { text: prefixQuoteReply(quote, message), keepQuote: null };
}

/**
 * Takes a leading quote block back out of a sent message. A block the user typed in the
 * standard form (`> ` lines, then a blank line or the end) cannot be told apart from a
 * carried quote, so it comes out too. A block the draft could not store, such as one past
 * the length cap, stays in the text.
 */
export function splitCarriedQuote(text: string): { quote: QuoteReply | null; text: string } {
  if (!text.startsWith("> ")) return { quote: null, text };
  const lines = text.split("\n");
  let index = 0;
  const quoted: string[] = [];
  while (index < lines.length && lines[index]!.startsWith("> ")) {
    quoted.push(lines[index]!.slice(2));
    index += 1;
  }
  const blankLineFollows = index < lines.length && lines[index] === "";
  if (!blankLineFollows && index !== lines.length) return { quote: null, text };
  const truncated = quoted[quoted.length - 1] === QUOTE_TRUNCATED_NOTE;
  const body = (truncated ? quoted.slice(0, -1) : quoted).join("\n").replace(/\s+$/g, "");
  if (!body) return { quote: null, text };
  const quote: QuoteReply = {
    id: "carried",
    text: body,
    ...(truncated ? { truncated: true } : {}),
  };
  // A block this module never stores, such as one longer than the cap, stays in the message:
  // the draft would reject it and the words would be gone.
  if (!isStoredQuoteReply(quote)) return { quote: null, text };
  if (quoteReplyBlock(quote) !== lines.slice(0, index).join("\n")) return { quote: null, text };
  return { quote, text: blankLineFollows ? lines.slice(index + 1).join("\n") : "" };
}
