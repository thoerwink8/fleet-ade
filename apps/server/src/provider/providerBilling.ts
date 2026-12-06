import type { ServerProvider } from "@t3tools/contracts";

// Claude reports the plan as `auth.type` (see claudeAuthMetadata). Enterprise is left out:
// its seats can bill by usage, and the snapshot does not say which.
const CLAUDE_SUBSCRIPTION_TYPE =
  /^(?:claude)?(?:pro|max(?:5x?|20x?|plan)?|team|free)(?:subscription)?$/;

/** A login the snapshot positively names as flat-rate; unknown, unsigned and unrecognised are not. */
export function providerBillsBySubscription(
  provider: Pick<ServerProvider, "driver" | "auth"> | undefined,
): boolean {
  if (provider === undefined || provider.auth.status !== "authenticated") return false;
  const type = provider.auth.type;
  if (type === undefined) return false;
  switch (provider.driver) {
    case "codex":
      return type === "chatgpt";
    case "claudeAgent":
      return CLAUDE_SUBSCRIPTION_TYPE.test(type.toLowerCase().replace(/[\s_-]+/g, ""));
    case "grok":
      return type === "cached_token";
    case "antigravity":
      return type === "oauth-personal";
    default:
      return false;
  }
}
