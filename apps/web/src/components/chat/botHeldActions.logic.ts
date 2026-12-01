import type { ThreadHeldAction } from "@t3tools/client-runtime/state/models";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
const FLEET_TASK_CREATE_TOOL = "fleet_task_create";
const DELEGATE_TASK_TOOL = "delegate_task";
const BRIEF_SHOWN_CHARACTERS = 40;

// A held tool's `target` is its argument list as JSON; only the fields the card words are read.
const decodeFleetTaskCreate = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      repo: Schema.optional(Schema.String),
      issue: Schema.optional(Schema.Number),
    }),
  ),
);
const decodeDelegateTask = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      task: Schema.optional(Schema.String),
      target: Schema.Struct({ environmentId: Schema.String }),
    }),
  ),
);

function fleetTaskCreateText(target: string | undefined): string | null {
  if (target === undefined) return null;
  const input = decodeFleetTaskCreate(target);
  if (Option.isNone(input)) return null;
  const { title, repo, issue } = input.value;
  const issueRef =
    repo === undefined
      ? issue === undefined
        ? null
        : `#${issue}`
      : issue === undefined
        ? repo
        : `${repo}#${issue}`;
  return `建子任务：${title?.trim() || "未命名"}${issueRef === null ? "" : `（${issueRef}）`}`;
}

/** The first characters of the brief on one line; a character is never cut in two. */
function briefHead(task: string | undefined): string {
  const characters = Array.from((task ?? "").replace(/\s+/gu, " ").trim());
  return characters.length > BRIEF_SHOWN_CHARACTERS
    ? `${characters.slice(0, BRIEF_SHOWN_CHARACTERS).join("")}…`
    : characters.join("");
}

function delegateTaskText(
  target: string | undefined,
  environmentNames: ReadonlyMap<string, string>,
): string | null {
  if (target === undefined) return null;
  const input = decodeDelegateTask(target);
  if (Option.isNone(input)) return null;
  const { environmentId } = input.value.target;
  const brief = briefHead(input.value.task);
  return `派活到 ${environmentNames.get(environmentId) ?? environmentId}${brief === "" ? "" : `：${brief}`}`;
}

/**
 * The action itself, worded here from its fields, never from the server's English `summary` (the
 * model's; shown only on a record written before the fields existed). `environmentNames` names
 * linked computers by id; an unknown one shows as its id.
 */
export function heldActionShown(
  held: Pick<ThreadHeldAction, "action" | "summary">,
  projectTitle: string | null,
  environmentNames: ReadonlyMap<string, string> = new Map(),
): HeldActionShown {
  const action = held.action;
  if (action === undefined) return { kind: "code", text: held.summary };
  switch (action.kind) {
    case "shell":
      return { kind: "code", text: action.command };
    case "mcp":
      return { kind: "text", text: `${action.server} 的 ${action.tool}` };
    case "t3-tool": {
      if (action.name === PROJECT_DELETE_TOOL) {
        return { kind: "text", text: `删除项目 ${projectTitle ?? action.target ?? ""}`.trim() };
      }
      const text =
        action.name === FLEET_TASK_CREATE_TOOL
          ? fleetTaskCreateText(action.target)
          : action.name === DELEGATE_TASK_TOOL
            ? delegateTaskText(action.target, environmentNames)
            : null;
      return text === null ? { kind: "code", text: action.name } : { kind: "text", text };
    }
  }
}

/** Whether the card shows a linked computer by name, so the names are worth looking up. */
export function heldActionNamesEnvironment(held: Pick<ThreadHeldAction, "action">): boolean {
  const action = held.action;
  return action?.kind === "t3-tool" && action.name === DELEGATE_TASK_TOOL;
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
