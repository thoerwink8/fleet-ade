import type { ThreadId } from "@t3tools/contracts";
import * as BotActionGuard from "@t3tools/provider-core/server/BotActionGuard";
import type { BotAction } from "@t3tools/provider-core/server/botActionPolicy";
import { tokenizeShellCommand } from "@t3tools/provider-core/server/shellTokens";
import * as Effect from "effect/Effect";
import type * as Context from "effect/Context";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { extractMcpToolCallIdentity, parsePermissionRequest } from "./runtimeModel.ts";

const STARTING_UP_REFUSAL =
  "This action did not run: the server has only just started and its bot guard is not ready yet. Wait a moment and try again.";
const UNDECIDED_REFUSAL =
  "This action did not run: the bot guard could not decide on it just now. This is temporary, so you may try again later. Do not split it up or rewrite it to get around the check.";

export const checkBotAction = Effect.fn("AcpAdapter.checkBotAction")(function* (
  guard: Context.Service.Shape<typeof BotActionGuard.BotActionGuardLink>,
  threadId: ThreadId,
  action: BotAction,
) {
  const answer = yield* guard.check({ threadId, action }).pipe(
    Effect.match({
      onSuccess: (verdict) => ({ kind: "verdict", verdict }) as const,
      onFailure: (error) => ({ kind: "error", error }) as const,
    }),
    Effect.catchDefect(() => Effect.succeed({ kind: "defect" } as const)),
  );

  const refusal =
    answer.kind === "defect" || answer.kind === "error"
      ? answer.kind === "error" && BotActionGuard.isGuardNotInstalled(answer.error)
        ? STARTING_UP_REFUSAL
        : UNDECIDED_REFUSAL
      : answer.verdict.decision === "hold"
        ? answer.verdict.message
        : undefined;
  if (refusal !== undefined) return yield* EffectAcpErrors.AcpRequestError.internalError(refusal);
});

function shellCommand(command: string, args: ReadonlyArray<string> | undefined): string {
  return [command, ...(args ?? [])]
    .map((token) =>
      tokenizeShellCommand(token)?.length === 1 ? token : `'${token.replaceAll("'", "'\\''")}'`,
    )
    .join(" ");
}

export function permissionBotAction(
  request: EffectAcpSchema.RequestPermissionRequest,
): BotAction | undefined {
  const { toolCall } = parsePermissionRequest(request);
  if (toolCall === undefined) return undefined;
  const mcp = extractMcpToolCallIdentity(toolCall);
  if (mcp !== undefined) return { kind: "mcp", server: mcp.server, tool: mcp.tool };
  return toolCall.command === undefined ? undefined : { kind: "shell", command: toolCall.command };
}

export { shellCommand };
