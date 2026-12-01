import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk";
import type { ThreadId } from "@t3tools/contracts";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import type { BotAction } from "@t3tools/provider-core/server/botActionPolicy";
import * as Effect from "effect/Effect";

/**
 * Our own MCP server: McpToolAccess already guards its tools. The name alone proves nothing, a
 * workspace `.mcp.json` can reuse it (source "project"). We register ours at query time, which
 * the SDK reports as "dynamic"; only that pair is skipped.
 */
const CLAUDE_T3_MCP_SERVER_NAME = "t3-code";
const CLAUDE_T3_MCP_SERVER_SOURCE = "dynamic";

/** Claude's shell tools. PowerShell is the Windows one; both take a `command` string. */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["Bash", "PowerShell"]);

const MCP_TOOL_PREFIX = "mcp__";

/** Only the tools the guard can read. Every other tool never leaves the CLI for this hook. */
const CLAUDE_BOT_ACTION_HOOK_MATCHER = "^(Bash|PowerShell|mcp__.*)$";

export interface ClaudeBotActionGuard {
  readonly check: (
    input: BotActionGuard.BotActionGuardInput,
  ) => Effect.Effect<BotActionGuard.BotActionGuardVerdict, BotActionGuard.BotActionGuardError>;
}

/** `mcp__<server>__<tool>`: the server name comes from the SDK when it says it, else from the name. */
function mcpParts(
  toolName: string,
  server: string | undefined,
): { readonly server: string; readonly tool: string } | null {
  if (!toolName.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = toolName.slice(MCP_TOOL_PREFIX.length);
  if (server !== undefined && rest.startsWith(`${server}__`)) {
    return { server, tool: rest.slice(server.length + 2) };
  }
  const split = rest.indexOf("__");
  if (split < 0) return { server: server ?? rest, tool: rest };
  return { server: server ?? rest.slice(0, split), tool: rest.slice(split + 2) };
}

/**
 * The action the guard should judge for this tool call, or null when the hook leaves the call
 * alone: a tool that is neither a shell nor an MCP tool, or one of our own MCP tools.
 */
function claudeBotActionForTool(input: {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly mcpServerName?: string | undefined;
  readonly mcpServerSource?: string | undefined;
}): BotAction | null {
  if (SHELL_TOOL_NAMES.has(input.toolName)) {
    const command =
      typeof input.toolInput === "object" && input.toolInput !== null
        ? Reflect.get(input.toolInput, "command")
        : undefined;
    return typeof command === "string" ? { kind: "shell", command } : null;
  }
  const mcp = mcpParts(input.toolName, input.mcpServerName);
  if (mcp === null) return null;
  const ours =
    mcp.server === CLAUDE_T3_MCP_SERVER_NAME &&
    input.mcpServerSource === CLAUDE_T3_MCP_SERVER_SOURCE;
  if (ours) return null;
  return { kind: "mcp", server: mcp.server, tool: mcp.tool };
}

/** The server is still starting: the guard is not installed yet. */
const STARTING_UP_REFUSAL =
  "This action did not run: the server has only just started and its bot guard is not ready yet. Wait a moment and try again.";

/** The guard broke while judging this action. */
const UNDECIDED_REFUSAL =
  "This action did not run: the bot guard could not decide on it just now. This is temporary, so you may try again later. Do not split it up or rewrite it to get around the check.";

const deny = (reason: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

/**
 * Asks the guard before Claude runs a shell command or a third-party MCP tool. The permission mode
 * stays as it was: this only adds a refusal. A guard that fails refuses too, since an action nobody
 * could classify must not run.
 */
export function makeClaudeBotActionHook(input: {
  readonly threadId: ThreadId;
  readonly guard: ClaudeBotActionGuard;
  readonly run: <A>(effect: Effect.Effect<A>) => Promise<A>;
}): HookCallbackMatcher {
  const hook: HookCallback = async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const action = claudeBotActionForTool({
      toolName: hookInput.tool_name,
      toolInput: hookInput.tool_input,
      mcpServerName: hookInput.mcp_server?.name,
      mcpServerSource: hookInput.mcp_server?.source,
    });
    if (action === null) return {};
    try {
      const answer = await input.run(
        input.guard.check({ threadId: input.threadId, action }).pipe(
          Effect.match({
            onSuccess: (verdict) => ({ verdict }) as const,
            onFailure: (error) => ({ error }) as const,
          }),
        ),
      );
      if ("verdict" in answer) {
        return answer.verdict.decision === "allow" ? {} : deny(answer.verdict.message);
      }
      return deny(
        BotActionGuard.isGuardNotInstalled(answer.error) ? STARTING_UP_REFUSAL : UNDECIDED_REFUSAL,
      );
    } catch {
      return deny(UNDECIDED_REFUSAL);
    }
  };
  return { matcher: CLAUDE_BOT_ACTION_HOOK_MATCHER, hooks: [hook] };
}
