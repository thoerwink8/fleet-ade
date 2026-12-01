import type { ThreadId } from "@t3tools/contracts";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import type { BotAction } from "@t3tools/provider-core/server/botActionPolicy";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Our own MCP servers, registered per thread by `codexThreadRuntimeParams`. */
const CODEX_T3_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);

export const STARTING_UP_REFUSAL =
  "This action did not run: the server has only just started and its bot guard is not ready yet. Wait a moment and try again.";
export const UNDECIDED_REFUSAL =
  "This action did not run: the bot guard could not decide on it just now. This is temporary, so you may try again later. Do not split it up or rewrite it to get around the check.";
export const UNREADABLE_REFUSAL =
  "This action did not run: the request did not say what it would do, so the bot guard could not judge it. Do not retry it as it is.";

export type CodexBotVerdict =
  | { readonly kind: "accept" }
  | { readonly kind: "refuse"; readonly text: string };

export const CODEX_BOT_ACCEPT: CodexBotVerdict = { kind: "accept" };

/**
 * The command as the shell would have received it. Codex sends a string for current
 * approvals and an argument array for the legacy `execCommandApproval`; an array is joined
 * back with quoting, so `["bash", "-lc", "git push --force"]` reads as `bash -lc 'git push --force'`.
 */
export function codexCommandText(
  command: string | ReadonlyArray<string> | null | undefined,
): string | undefined {
  if (command === undefined || command === null) return undefined;
  const text =
    typeof command === "string"
      ? command
      : command
          .map((token) =>
            /^[a-zA-Z0-9_@%+=:,./-]+$/u.test(token) ? token : `'${token.replaceAll("'", "'\\''")}'`,
          )
          .join(" ");
  return text.trim() === "" ? undefined : text;
}

/** The action a Codex MCP tool approval asks about, or undefined when it is not one. */
export function codexMcpToolApproval(payload: {
  readonly serverName: string;
  readonly _meta?: unknown;
}): { readonly server: string; readonly tool: string | undefined } | undefined {
  const meta = payload._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  if (Reflect.get(meta, "codex_approval_kind") !== "mcp_tool_call") return undefined;
  const tool = Reflect.get(meta, "tool_name");
  return { server: payload.serverName, tool: typeof tool === "string" ? tool : undefined };
}

/** Whether a tool approval is for one of our own servers, which `McpToolAccess` already guards. */
export const isCodexT3McpServer = (server: string, threadHasT3Mcp: boolean): boolean =>
  threadHasT3Mcp && CODEX_T3_MCP_SERVER_NAMES.has(server);

/**
 * Asks the guard about one action of a bot turn. A hold, an error and a defect all refuse: an
 * action nobody could classify must not run.
 */
export const checkCodexBotAction = Effect.fn("CodexAdapterV2.checkBotAction")(function* (
  guard: Pick<Context.Service.Shape<typeof BotActionGuard.BotActionGuardLink>, "check">,
  threadId: ThreadId,
  action: BotAction | undefined,
): Effect.fn.Return<CodexBotVerdict> {
  if (action === undefined) return { kind: "refuse", text: UNREADABLE_REFUSAL };
  const answer = yield* guard.check({ threadId, action }).pipe(
    Effect.match({
      onSuccess: (verdict) => ({ kind: "verdict", verdict }) as const,
      onFailure: (error) => ({ kind: "error", error }) as const,
    }),
    Effect.catchDefect(() => Effect.succeed({ kind: "defect" } as const)),
  );
  if (answer.kind === "verdict") {
    return answer.verdict.decision === "allow"
      ? CODEX_BOT_ACCEPT
      : { kind: "refuse", text: answer.verdict.message };
  }
  return {
    kind: "refuse",
    text:
      answer.kind === "error" && BotActionGuard.isGuardNotInstalled(answer.error)
        ? STARTING_UP_REFUSAL
        : UNDECIDED_REFUSAL,
  };
});
