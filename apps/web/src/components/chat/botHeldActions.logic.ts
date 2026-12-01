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

/** Where the bot tried it: the thread it works on now reads "当前会话", an earlier one by title. */
export function heldActionOriginLabel(input: {
  readonly originThreadId: string;
  readonly currentThreadId: string;
  readonly originTitle: string | null;
}): string {
  if (input.originThreadId === input.currentThreadId) return "当前会话";
  return input.originTitle ?? "较早的会话";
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
