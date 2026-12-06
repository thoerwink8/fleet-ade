export interface AssistantReplyOption {
  readonly label: string;
  readonly title: string;
  readonly recommended?: true;
}

const OPTION_TITLE_MAX_LENGTH = 32;

// One option line: optional markdown bullet or ordered-list number, then a bold or plain
// letter/digit label, then content. Ordered numbers are markdown syntax, not the option key,
// so they never enter the label.
const OPTION_LINE =
  /^\s*(?:(?:[-*+]|\d{1,2}[.)])\s+)?(?:\*\*|__)?\s*(?:(\*\*|__)?([A-Z])|([A-Z])|([1-9]))\s*?(?:(\*\*|__))?([:：.)）]|(?=[\s(（【[])|(?=$))\s*(.+?)\s*$/;

function matchOptionLine(line: string): { label: string; content: string } | null {
  const match = OPTION_LINE.exec(line);
  if (!match) return null;
  const label = match[2] ?? match[3] ?? match[4];
  if (!label) return null;
  const content = match[7] ?? "";
  if (!content.trim()) return null;
  return { label, content };
}

function isPositiveRecommendation(content: string): boolean {
  if (content.includes("推荐") && !content.includes("不推荐")) return true;
  const lower = content.toLowerCase();
  if (!lower.includes("recommend")) return false;
  return !/\b(?:not|n't)\s+(?:really\s+)?recommend/.test(lower);
}

function parseTitle(content: string): string {
  const firstSentence =
    content
      .split(/[—–\n]|\s+-\s/)[0]
      ?.split(/(?<=[。！？.!?])\s/)[0]
      ?.split(/[:：]/)[0] ?? "";
  const cleaned = firstSentence
    .replace(/\*\*|__|`/g, "")
    .replace(/[(（【[]\s*推荐(?:方案|之选)?\s*[)）】\]]/i, "")
    .replace(/[(（【[]\s*(?:my\s+)?recommend(?:ed|ation)?\s*[)）】\]]/i, "")
    .replace(/推荐(?:方案|之选)?/, "")
    .replace(/\b(?:my\s+)?recommend(?:ed|ation)?\b/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s,，;；:：.。、]+$/, "")
    .replace(/^[,，;；:：.。、\s]+/, "")
    .trim();
  if (cleaned.length <= OPTION_TITLE_MAX_LENGTH) return cleaned;
  return `${cleaned.slice(0, OPTION_TITLE_MAX_LENGTH)}…`;
}

function labelsSequence(labels: ReadonlyArray<string>): boolean {
  if (labels.length < 2) return false;
  if (/^[A-Z]$/.test(labels[0] ?? "")) {
    return labels.every((label, index) => label.charCodeAt(0) === "A".charCodeAt(0) + index);
  }
  if (/^[1-9]$/.test(labels[0] ?? "")) {
    return labels.every((label, index) => label === String(index + 1));
  }
  return false;
}

/**
 * Buttons only when the reply ends on a lettered/numbered option list where exactly one
 * option carries a positive 推荐/recommended marker. Anything ambiguous returns null.
 */
export function parseAssistantReplyOptions(
  text: string,
): ReadonlyArray<AssistantReplyOption> | null {
  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd) return null;
  const blocks = trimmedEnd.split(/\n[ \t]*\n/);
  const lastBlock = blocks[blocks.length - 1];
  if (!lastBlock) return null;
  const lines = lastBlock.split("\n");
  if (lines.length < 2) return null;

  const parsed = lines.map((line) => matchOptionLine(line));
  if (parsed.some((line) => line === null)) return null;
  const entries = parsed as Array<{ label: string; content: string }>;

  const kinds = new Set(entries.map((entry) => (/^[A-Z]$/.test(entry.label) ? "letter" : "digit")));
  if (kinds.size !== 1) return null;
  if (!labelsSequence(entries.map((entry) => entry.label))) return null;

  const recommendedIndexes = entries.flatMap((entry, index) =>
    isPositiveRecommendation(entry.content) ? [index] : [],
  );
  if (recommendedIndexes.length !== 1) return null;

  const options = entries.map((entry, index) => {
    const title = parseTitle(entry.content);
    return {
      label: entry.label,
      title,
      ...(index === recommendedIndexes[0] ? { recommended: true as const } : {}),
    };
  });
  if (options.some((option) => option.title === "")) return null;
  return options;
}
