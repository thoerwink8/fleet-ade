import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2PlanStep, ScopedThreadRef } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ListTodoIcon } from "lucide-react";
import { memo, useId, useState } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { InlineButton } from "../ui/button";
import {
  countRunningSubagents,
  pinnedPlanHeadingLabel,
  pinnedPlanStepStatusLabel,
  pinnedPlanSubagentsLabel,
  resolvePinnedPlanExpanded,
  togglePinnedPlanExpanded,
  type PinnedPlanManualToggle,
  type PinnedPlanView,
} from "./PinnedPlanCard.logic";
import { openBackgroundTasks } from "./ThreadHeaderTasks";
import { resolveThreadDetailsVisibility } from "./threadDetailsItems";
import { useBackgroundWork } from "./useBackgroundWork";

// Static marks, no animation: done is a filled check, running a solid disc, not started a hollow ring.
function PinnedPlanStepIcon({ status }: { readonly status: OrchestrationV2PlanStep["status"] }) {
  switch (status) {
    case "completed":
      return (
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-success-foreground text-background"
        >
          <CheckIcon className="size-3" strokeWidth={3} />
        </span>
      );
    case "running":
      return (
        <span
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 rounded-full bg-info-foreground ring-2 ring-info-foreground/25"
        />
      );
    case "pending":
      return (
        <span
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 rounded-full border-2 border-muted-foreground/50"
        />
      );
  }
}

/** Under the running step: how many subagents are running, opening 后台任务 on press. */
function PinnedPlanSubagentsLine({
  threadRef,
  presentation,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly presentation: ThreadPanelPresentation;
}) {
  const { rows } = useBackgroundWork(threadRef.environmentId, threadRef.threadId);
  const sectionShown = useClientSettings(
    (settings) => resolveThreadDetailsVisibility(settings).tasks,
  );
  const label = pinnedPlanSubagentsLabel("active", countRunningSubagents(rows));
  if (label === null) return null;
  return (
    <InlineButton
      size="row"
      tone="muted"
      data-pinned-plan-subagents
      aria-label={`${label}，打开后台任务`}
      onClick={() => openBackgroundTasks(threadRef, presentation, sectionShown)}
      className="w-fit"
    >
      {label}
    </InlineButton>
  );
}

export const PinnedPlanCard = memo(function PinnedPlanCard({
  threadRef,
  presentation,
  plan,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly presentation: ThreadPanelPresentation;
  readonly plan: PinnedPlanView;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const panelId = useId();
  const [manualToggle, setManualToggle] = useState<PinnedPlanManualToggle | null>(null);
  const expanded = resolvePinnedPlanExpanded({ threadKey, plan, manualToggle });
  const heading = pinnedPlanHeadingLabel(plan.phase);
  const collapsedPreview = !expanded && plan.phase === "active" ? plan.runningStep?.text : null;
  const active = plan.phase === "active";

  return (
    <section
      aria-label={heading}
      data-pinned-plan-card="true"
      data-pinned-plan-phase={plan.phase}
      data-pinned-plan-expanded={expanded ? "true" : "false"}
      className={cn(
        "w-full min-w-0 overflow-hidden rounded-xl border bg-card shadow-xs",
        active ? "border-border" : "border-border/60",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        data-scroll-anchor-ignore
        onClick={() =>
          setManualToggle((current) =>
            togglePinnedPlanExpanded({ threadKey, plan, manualToggle: current }),
          )
        }
        className="fa-touch fa-touch--y flex min-h-10 w-full min-w-0 cursor-pointer items-center gap-2 px-4 py-2 text-left text-sm transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <ListTodoIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">
          <span className={cn("font-medium", active ? "text-foreground" : "text-muted-foreground")}>
            {heading}
          </span>
          {collapsedPreview ? (
            <span className="text-muted-foreground">{` · ${collapsedPreview}`}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
          <span className="text-xs tabular-nums">
            {plan.completedCount}/{plan.totalCount}
          </span>
          {expanded ? (
            <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0" />
          ) : (
            <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0" />
          )}
        </span>
      </button>
      {expanded ? (
        <div id={panelId} className="border-t border-border/60 px-4 py-3">
          {plan.explanation ? (
            <p className="mb-2 break-words text-xs text-muted-foreground">{plan.explanation}</p>
          ) : null}
          <ol className="flex min-w-0 flex-col gap-2">
            {plan.steps.map((step) => (
              <li
                key={step.id}
                data-pinned-plan-step-status={step.status}
                className="flex min-w-0 items-start gap-2.5 text-sm/5"
              >
                <PinnedPlanStepIcon status={step.status} />
                <span className="sr-only">{pinnedPlanStepStatusLabel(step.status)}</span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span
                    className={cn(
                      "break-words",
                      step.status === "completed"
                        ? "text-muted-foreground line-through decoration-muted-foreground/50"
                        : step.status === "running"
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                    )}
                  >
                    {step.text}
                  </span>
                  {active && plan.runningStep?.id === step.id ? (
                    <PinnedPlanSubagentsLine threadRef={threadRef} presentation={presentation} />
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
});
