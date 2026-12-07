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

// A recommendation is a label-style marker, not the word appearing anywhere: bracketed
// （推荐）/(recommended), or bare 推荐 leading the option's content.
const BRACKETED_MARKER = /[(（【[]\s*(?:推荐(?:方案)?|recommend(?:ed|ation)?)\s*[)）】\]]/i;
const LEADING_MARKER = /^推荐(?:方案)?(?=[\s:：.。、,，;；·]|$)/;
// Negation wins over any positive match; without it "not recommended" would count twice.
const CHINESE_NEGATION = /不.{0,3}推荐|别推荐|不建议/;
const ENGLISH_NEGATION = /(?:not|n't|never)\s+(?:\w+\s+)?recommend/i;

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
  if (CHINESE_NEGATION.test(content) || ENGLISH_NEGATION.test(content)) return false;
  return BRACKETED_MARKER.test(content) || LEADING_MARKER.test(content);
}

function parseTitle(content: string): string {
  const withoutMarker = content
    .replace(BRACKETED_MARKER, "")
    .replace(LEADING_MARKER, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[,，;；:：.。、\s]+/, "")
    .replace(/[\s,，;；:：.。、]+$/, "");
  const firstSentence =
    withoutMarker
      .split(/[—–\n]|\s+-\s/)[0]
      ?.split(/(?<=[。！？])|(?<=[.!?])\s/)[0]
      ?.split(/[:：]/)[0] ?? "";
  const cleaned = firstSentence.trim().replace(/[\s,，;；:：.。、]+$/, "");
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
  // An odd number of fences means the tail lines may be inside a code block that
  // never closes, where blank lines do not separate paragraphs.
  let inFence = false;
  for (const line of trimmedEnd.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
  }
  if (inFence) return null;

  const blocks = trimmedEnd.split(/\n[ \t]*\n/);
  const lastBlock = blocks[blocks.length - 1];
  if (!lastBlock) return null;
  const lines = lastBlock.split("\n");

  const parsed = lines.map((line) => {
    // Four spaces or a tab is an indented markdown code block, not an option line.
    if (/^(?: {4}|\t)/.test(line)) return null;
    return matchOptionLine(line);
  });
  if (parsed.some((line) => line === null)) return null;
  const entries = parsed as Array<{ label: string; content: string }>;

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
