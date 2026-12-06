/**
 * The row 发送并跳到下一个等你处理的会话 opens: the next row after the current one in the sidebar's
 * order that sits under 等你处理, wrapping to the top. The caller passes the rows the sidebar shows
 * (its filters and shelves already applied), so a hidden or nested child thread is never a target.
 */
export function resolveNextWaitingThreadKey(input: {
  readonly orderedKeys: readonly string[];
  /** Rows under 等你处理 that count; the open thread's own demoted row is not among them. */
  readonly waitingKeys: ReadonlySet<string>;
  readonly currentKey: string;
}): string | null {
  const { orderedKeys, waitingKeys, currentKey } = input;
  const candidates = orderedKeys.filter((key) => key !== currentKey && waitingKeys.has(key));
  const currentIndex = orderedKeys.indexOf(currentKey);
  return candidates.find((key) => orderedKeys.indexOf(key) > currentIndex) ?? candidates[0] ?? null;
}
