import type { ThreadHeldAction } from "@t3tools/client-runtime/state/models";

export type HeldActionOutcome =
  | { readonly status: "idle" }
  | { readonly status: "sending"; readonly resolution: "approve" | "decline" }
  | { readonly status: "answered"; readonly resolution: "approve" | "decline" }
  | { readonly status: "failed"; readonly message: string };

export const HELD_ACTION_PERMIT_NOTE = "批准后 24 小时内可用一次";

export const HELD_ACTION_READ_ONLY_REASON = "此连接只能查看，无法批准或拒绝。";

export function heldActionCategoryLabel(category: ThreadHeldAction["category"]): string {
  return category === "delete" ? "删除" : "花钱";
}

export function heldActionTitle(held: Pick<ThreadHeldAction, "category">): string {
  return `暂缓动作 · ${heldActionCategoryLabel(held.category)}`;
}

/** Where the bot tried it: the thread it works on now, or an earlier one the card links to. */
export function heldActionOrigin(input: {
  readonly originThreadId: string;
  readonly currentThreadId: string;
}): { readonly kind: "current" } | { readonly kind: "thread"; readonly threadId: string } {
  return input.originThreadId === input.currentThreadId
    ? { kind: "current" }
    : { kind: "thread", threadId: input.originThreadId };
}

export type HeldActionShown =
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "text"; readonly text: string };

const PROJECT_DELETE_TOOL = "t3_project_delete";

/**
 * The action itself, worded here from its fields: a command as written, our delete tool as
 * "删除项目 X", a third-party tool by its server. The server's English `summary` is for the
 * model; it shows only on a record written before the fields existed.
 */
export function heldActionShown(
  held: Pick<ThreadHeldAction, "action" | "summary">,
  projectTitle: string | null,
): HeldActionShown {
  const action = held.action;
  if (action === undefined) return { kind: "code", text: held.summary };
  switch (action.kind) {
    case "shell":
      return { kind: "code", text: action.command };
    case "mcp":
      return { kind: "text", text: `${action.server} 的 ${action.tool}` };
    case "t3-tool":
      return action.name === PROJECT_DELETE_TOOL
        ? { kind: "text", text: `删除项目 ${projectTitle ?? action.target ?? ""}`.trim() }
        : { kind: "code", text: action.name };
  }
}

/** The project id a held action names, when its tool acts on one. */
export function heldActionProjectId(held: Pick<ThreadHeldAction, "action">): string | null {
  const action = held.action;
  return action?.kind === "t3-tool" && action.name === PROJECT_DELETE_TOOL
    ? (action.target ?? null)
    : null;
}

export function heldActionOutcomeText(outcome: HeldActionOutcome): string | null {
  switch (outcome.status) {
    case "answered":
      return outcome.resolution === "approve"
        ? "已批准，已通知智能体可以重做一次。"
        : "已拒绝，已通知智能体换个办法。";
    case "failed":
      return outcome.message;
    default:
      return null;
  }
}

/** The header count of a bot session: held actions wait on you beside the child rows. */
export function countWithHeldActions<T extends { readonly attention: number }>(
  counts: T,
  heldActionCount: number,
): T {
  return heldActionCount === 0
    ? counts
    : { ...counts, attention: counts.attention + heldActionCount };
}
