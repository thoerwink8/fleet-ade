/**
 * The composer shows one banner for "can't go on": a lost connection or a failed turn, never
 * both. A lost connection wins because "再试一次" cannot be sent while the computer is away; the
 * failure is only hidden, so it returns on its own once the connection is back.
 */
export function resolveExclusiveBanner(input: {
  readonly offline: boolean;
  readonly failure: boolean;
}): "offline" | "failure" | null {
  if (input.offline) return "offline";
  return input.failure ? "failure" : null;
}
