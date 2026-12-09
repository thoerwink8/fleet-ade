import type { ExternalQuotaGroup } from "@t3tools/contracts";

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * Short reset time for a narrow row: no seconds, and the year only when it is not the current one.
 * Falls back to the raw text when it is not a date.
 */
export function formatQuotaReset(resetsAt: string, now: Date = new Date()): string {
  const parsed = Date.parse(resetsAt);
  if (Number.isNaN(parsed)) return resetsAt;
  const date = new Date(parsed);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === now.getFullYear()
    ? `${day} ${clock}`
    : `${date.getFullYear()}/${day} ${clock}`;
}

/**
 * Heading per group. Groups sharing a name get their account hint; when that is missing or still
 * not unique, a 1-based ordinal among the identical headings is appended so no two headings match.
 */
export function quotaGroupHeadings(groups: readonly ExternalQuotaGroup[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const group of groups) counts.set(group.name, (counts.get(group.name) ?? 0) + 1);
  const withAccount = groups.map((group) =>
    (counts.get(group.name) ?? 0) > 1 && group.account
      ? `${group.name} · ${group.account}`
      : group.name,
  );
  const totals = new Map<string, number>();
  for (const heading of withAccount) totals.set(heading, (totals.get(heading) ?? 0) + 1);
  const seen = new Map<string, number>();
  return withAccount.map((heading) => {
    if ((totals.get(heading) ?? 0) <= 1) return heading;
    const index = (seen.get(heading) ?? 0) + 1;
    seen.set(heading, index);
    return `${heading} ${index}`;
  });
}
