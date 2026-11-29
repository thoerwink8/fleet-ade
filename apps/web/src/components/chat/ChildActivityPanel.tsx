import {
  AuthOrchestrationOperateScope,
  type ChildSummaryDetail,
  type ChildSummaryListItem,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { ChevronUpIcon, MessagesSquareIcon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { newMessageId } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../../types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  childCorrectionDisabledReason,
  presentChildActivity,
  resolveChildPreviewTarget,
  type ChildActivityRow,
} from "./childActivity.logic";
import { useChildActivityStore } from "./childActivityStore";

function DetailField({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[4rem_minmax(0,1fr)] gap-3 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

function ChildPreview(props: {
  readonly row: ChildActivityRow;
  readonly detail: ChildSummaryDetail | null;
  readonly detailSettled: boolean;
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
}) {
  const { item } = props.row;
  const childEnvironmentId = item.environmentId ?? props.environmentId;
  const shell = useThreadShell(scopeThreadRef(childEnvironmentId, item.threadId));
  const canOperate = useEnvironmentScope(childEnvironmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const disabledReason = childCorrectionDisabledReason(canOperate, shell?.runtime?.status);
  const detail = props.detail;

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = message.trim();
    if (!text || disabledReason !== null || sending) return;
    setSending(true);
    const result = await startTurn({
      environmentId: childEnvironmentId,
      input: {
        threadId: item.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text,
          attachments: [],
          senderThreadId: props.parentThreadId,
        },
        runtimeMode: shell?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: shell?.interactionMode ?? DEFAULT_INTERACTION_MODE,
        dispatchMode: "steer",
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "无法发送纠正",
          description: failure instanceof Error ? failure.message : "请稍后再试。",
        }),
      );
      return;
    }
    setMessage("");
  };

  return (
    <div className="flex flex-col gap-3">
      <PopoverTitle>{item.title || "子会话"}</PopoverTitle>
      <div>
        <DetailField label="目标">{detail?.goal || item.goalSummary || "还没有目标"}</DetailField>
        <DetailField label="更改文件">
          {!props.detailSettled ? (
            "正在读取…"
          ) : detail === null || detail.files.length === 0 ? (
            "还没有文件更改"
          ) : (
            <ul className="m-0 list-none p-0">
              {detail.files.map((file) => (
                <li key={file.path} className="flex justify-between gap-3 py-0.5">
                  <span className="min-w-0 truncate">{file.path}</span>
                  <span className="shrink-0 text-meta text-muted-foreground">
                    +{file.additions} −{file.deletions}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </DetailField>
        <DetailField label="分支">{detail?.branch ?? item.branch ?? "无分支"}</DetailField>
        <DetailField label="PR">
          {detail?.prNumber == null ? "无 PR" : `#${detail.prNumber}`}
        </DetailField>
        <DetailField label="最近命令">
          {detail?.latestCommand?.split("\n", 1)[0] || "还没有命令"}
        </DetailField>
      </div>
      <form
        onSubmit={(event) => void send(event)}
        className="flex flex-col gap-2 border-t border-border pt-3"
      >
        <label htmlFor={`child-correction-${item.threadId}`} className="text-sm font-medium">
          跟它说一句
        </label>
        <Input
          id={`child-correction-${item.threadId}`}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          placeholder={disabledReason ?? "回车后插队发送"}
          disabled={disabledReason !== null || sending}
          aria-describedby={
            disabledReason === null ? undefined : `child-correction-reason-${item.threadId}`
          }
        />
        {disabledReason !== null ? (
          <p
            id={`child-correction-reason-${item.threadId}`}
            className="m-0 text-meta text-muted-foreground"
          >
            {disabledReason}
          </p>
        ) : null}
      </form>
    </div>
  );
}

function ChildRow(props: {
  readonly row: ChildActivityRow;
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly previewTarget: string | null;
  readonly onPreviewChange: (threadId: string, open: boolean) => void;
}) {
  const { item } = props.row;
  const open = props.previewTarget === item.threadId;
  const detailQuery = useEnvironmentQuery(
    open
      ? orchestrationEnvironment.commandChildDetail({
          environmentId: item.environmentId ?? props.environmentId,
          input: { threadId: item.threadId },
        })
      : null,
  );
  const reason = item.phase === "卡住" && item.reason ? ` · ${item.reason}` : "";
  const repo = props.row.showRepo ? item.repo : null;
  const issue = props.row.issueNumber === null ? null : `#${props.row.issueNumber}`;

  return (
    <li>
      <Popover open={open} onOpenChange={(next) => props.onPreviewChange(item.threadId, next)}>
        <PopoverTrigger
          openOnHover
          render={
            <button
              type="button"
              className="group flex min-h-13 w-full min-w-0 cursor-pointer flex-col justify-center rounded-md px-2.5 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            />
          }
          aria-label={`${item.title || "子会话"}，${item.phase}${reason}`}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium">
              {item.title || "子会话"}
            </span>
            <span
              className={
                item.phase === "卡住"
                  ? "shrink-0 text-sm text-destructive"
                  : "shrink-0 text-sm text-muted-foreground"
              }
            >
              {item.phase}
            </span>
          </span>
          <span className="mt-0.5 truncate text-meta text-muted-foreground">
            {item.activity || item.reason || "等待动态"}
          </span>
          {repo || issue ? (
            <span className="mt-0.5 truncate text-meta text-muted-foreground">
              {[repo, issue].filter(Boolean).join(" · ")}
            </span>
          ) : null}
          <span className="mt-1 hidden text-meta text-muted-foreground group-hover:block group-focus-visible:block">
            跟它说一句
          </span>
        </PopoverTrigger>
        <PopoverPopup
          side="left"
          align="start"
          width="md"
          className="max-w-[calc(100vw-1rem)]"
          data-child-preview={item.threadId}
        >
          <ChildPreview
            row={props.row}
            detail={detailQuery.data}
            detailSettled={detailQuery.isSuccess}
            environmentId={props.environmentId}
            parentThreadId={props.parentThreadId}
          />
        </PopoverPopup>
      </Popover>
    </li>
  );
}

export function ChildActivityList(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<ChildSummaryListItem>;
  readonly loading?: boolean;
  readonly collapsed?: boolean;
  readonly onToggleCollapsed?: () => void;
}) {
  const [repo, setRepo] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<string | null>(null);
  const model = presentChildActivity(props.items, repo);
  const onPreviewChange = (threadId: string, open: boolean) =>
    setPreviewTarget((current) => resolveChildPreviewTarget(current, threadId, open));

  if (props.collapsed) {
    // A vertical strip is not a control geometry `Button` owns, so this is a plain element.
    return (
      <button
        type="button"
        className="flex h-full min-h-16 w-full cursor-pointer flex-col items-center gap-2 rounded-md px-1 py-2 text-muted-foreground [writing-mode:vertical-rl] hover:bg-accent"
        onClick={props.onToggleCollapsed}
        aria-label="展开子会话动态"
      >
        <span className="text-meta">子会话</span>
        {model.needsYouCount > 0 ? (
          <span className="text-meta font-medium text-destructive">{model.needsYouCount}</span>
        ) : null}
      </button>
    );
  }

  return (
    <div data-child-activity>
      <div className="flex min-h-8 items-center justify-between gap-2 px-2.5">
        <h3 className="m-0 truncate text-meta font-medium text-muted-foreground">
          子会话动态 <span className="font-normal">{props.items.length}</span>
        </h3>
        <div className="flex items-center gap-2">
          {model.needsYouCount > 0 ? (
            <span className="text-meta text-muted-foreground">要你看 {model.needsYouCount}</span>
          ) : null}
          {props.onToggleCollapsed ? (
            <Button
              variant="ghost"
              size="xs"
              icon
              onClick={props.onToggleCollapsed}
              aria-label="收起子会话动态"
            >
              <ChevronUpIcon />
            </Button>
          ) : null}
        </div>
      </div>
      {model.repos.length > 1 ? (
        <div className="px-2.5 pb-1">
          <Select value={repo} onValueChange={(value) => setRepo(value)}>
            <SelectTrigger size="xs" variant="ghost" aria-label="按仓筛选">
              <SelectValue placeholder="全部仓库" />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={null}>全部仓库</SelectItem>
              {model.repos.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      {model.rows.length === 0 ? (
        <p className="m-0 px-2.5 py-3 text-sm text-muted-foreground">
          {props.loading ? "正在读取…" : "还没有派出的子会话"}
        </p>
      ) : (
        <ul aria-label="子会话动态" className="m-0 list-none p-0">
          {model.rows.map((row) => (
            <ChildRow
              key={row.item.threadId}
              row={row}
              environmentId={props.environmentId}
              parentThreadId={props.threadId}
              previewTarget={previewTarget}
              onPreviewChange={onPreviewChange}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function useCommandChildRows(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly items: ReadonlyArray<ChildSummaryListItem>; readonly loading: boolean } {
  // First paint comes from the one-shot query: it returns real rows or a real empty answer in one
  // round trip. The stream only emits after its first server event (its scan seed is dropped), so
  // once it has data it is the newer truth and wins. Without this split, a fresh mount would flash
  // the seed as a fake empty state for the length of a round trip on remote connections.
  const input = { threadId };
  const query = useEnvironmentQuery(
    orchestrationEnvironment.commandChildren({ environmentId, input }),
  );
  const stream = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandChildren({ environmentId, input }),
  );
  const items = stream.data ?? query.data?.children ?? [];
  return {
    items,
    loading: items.length === 0 && query.data === null && query.isPending,
  };
}

export function ChildActivitySection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const rows = useCommandChildRows(props.environmentId, props.threadId);
  return (
    <section
      aria-label="子会话动态"
      className="border-border/65 px-2 pt-2 pb-2.5 [&:not(:first-child)]:border-t"
    >
      <ChildActivityList
        environmentId={props.environmentId}
        threadId={props.threadId}
        items={rows.items}
        loading={rows.loading}
        collapsed={collapsed}
        onToggleCollapsed={() => setCollapsed((value) => !value)}
      />
    </section>
  );
}

export function ChildActivityLauncher(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const open = useChildActivityStore((state) => state.open);
  const setOpen = useChildActivityStore((state) => state.setOpen);
  const rows = useCommandChildRows(props.environmentId, props.threadId);
  const items = rows.items;
  const model = presentChildActivity(items, null);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="sm:hidden"
        onClick={() => setOpen(true)}
        aria-label={`${model.runningCount} 在做 · ${model.needsYouCount} 要你看`}
      >
        <MessagesSquareIcon />
        <span>
          {model.runningCount} 在做 · {model.needsYouCount} 要你看
        </span>
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetPopup side="bottom" className="h-dvh">
          <SheetHeader>
            <SheetTitle>子会话动态</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <ChildActivityList
              environmentId={props.environmentId}
              threadId={props.threadId}
              items={items}
              loading={rows.loading}
            />
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}
