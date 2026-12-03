import { settingsSecretLiteral, type ClaudeRelay } from "@t3tools/contracts";

/** Claude Code sends this variable as `Authorization: Bearer`; `ANTHROPIC_API_KEY` would be `x-api-key`. */
const CLAUDE_RELAY_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

// Whatever else could pick another endpoint or another credential: the official login, a cloud
// provider, or a key left in the host environment. Model-choice variables stay; they are the
// user's mapping for the relay.
const CONFLICTING_VARIABLES =
  /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|UNIX_SOCKET|PROFILE|FEDERATION_RULE_ID|ORGANIZATION_ID|WORKSPACE_ID|(?:BEDROCK|VERTEX|FOUNDRY|AWS|GOOGLE_CLOUD)_.*)|CLAUDE_CODE_(?:OAUTH_TOKEN|OAUTH_REFRESH_TOKEN|USE_.*|SKIP_.*_AUTH)|AWS_BEARER_TOKEN_BEDROCK)$/;

/**
 * Every Claude launch for a relay instance goes through here; the key stays in the child's
 * environment, never argv. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` stays unset: it forces permission mode
 * back to default. `PROVIDER_MANAGED_BY_HOST` keeps the user's settings files off the routing.
 */
export function applyClaudeRelay(
  relay: ClaudeRelay | undefined,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (relay === undefined) return environment;
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(environment)) {
    if (!CONFLICTING_VARIABLES.test(name.toUpperCase())) next[name] = value;
  }
  next.ANTHROPIC_BASE_URL = relay.baseUrl;
  const apiKey = settingsSecretLiteral(relay.apiKey);
  if (apiKey !== "") next[CLAUDE_RELAY_TOKEN_ENV] = apiKey;
  next.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
  return next;
}

/** Appended to the home-based continuation key: a thread started through one relay is not resumable through another. */
export const claudeRelayContinuationSuffix = (relay: ClaudeRelay | undefined): string =>
  relay === undefined ? "" : `:relay:${relay.baseUrl}`;
