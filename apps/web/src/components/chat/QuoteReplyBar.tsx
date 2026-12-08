import { QuoteIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { createQuoteReply, quoteReplyPreview, type QuoteReply } from "./quoteReply.logic";

/** The message action that pins the message above the input as a quote. */
export function QuoteReplyButton({
  messageId,
  text,
  onQuote,
}: {
  readonly messageId: string;
  readonly text: string;
  readonly onQuote?: ((quote: QuoteReply) => boolean) | undefined;
}) {
  if (!onQuote || !text.trim()) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="sm"
            icon
            variant="muted"
            aria-label="引用回复"
            onClick={() => {
              const quote = createQuoteReply(messageId, text);
              if (quote) onQuote(quote);
            }}
          />
        }
      >
        <QuoteIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">引用回复</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The quoted message pinned above the input. It stays visible when the composer collapses
 * on a phone, so the cancel button must sit inside this strip.
 */
export function QuoteReplyBar({
  quote,
  onCancel,
  className,
}: {
  readonly quote: QuoteReply;
  readonly onCancel: () => void;
  readonly className?: string;
}) {
  return (
    <div
      data-quote-reply-bar="true"
      className={cn(
        "flex items-start gap-2 border-b border-border/60 px-3 py-1.5 text-muted-foreground",
        className,
      )}
    >
      <QuoteIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span
        className="min-w-0 flex-1 whitespace-pre-wrap wrap-break-word text-xs leading-4 line-clamp-2"
        dir={textDirection(quote.text)}
      >
        {quoteReplyPreview(quote.text)}
      </span>
      <button
        type="button"
        aria-label="取消引用"
        onClick={onCancel}
        className="shrink-0 rounded-md p-0.5 hover:bg-foreground/5 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
      >
        <XIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
