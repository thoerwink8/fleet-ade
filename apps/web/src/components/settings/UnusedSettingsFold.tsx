import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useEnvironments } from "../../state/environments";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { useSettingsSearchTargetId } from "./settingsLayout";
import { shouldFoldUnusedSettings } from "./unusedSettingsFold.logic";

/**
 * Folds a settings group the user has no reason to look at yet: one computer and every value in it
 * still at its default. The children stay in one place in the tree, so a value changed inside an
 * open fold does not remount the field being edited.
 */
export function UnusedSettingsFold({
  title,
  hint,
  targetIds,
  changedFromDefault,
  children,
}: {
  readonly title: string;
  readonly hint: string;
  /** Search targets inside, so a search jump opens the fold before its row mounts. */
  readonly targetIds: ReadonlyArray<string>;
  readonly changedFromDefault: boolean;
  readonly children: ReactNode;
}) {
  const { environments } = useEnvironments();
  const searchTargetId = useSettingsSearchTargetId();
  const [userOpen, setUserOpen] = useState(false);
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId !== null && targetIds.includes(searchTargetId)) setUserOpen(true);
  }
  const folded = shouldFoldUnusedSettings({
    environments,
    changedFromDefault,
    searchTargetId,
    targetIds,
  });

  return (
    <Collapsible open={userOpen || !folded} onOpenChange={setUserOpen}>
      {folded || userOpen ? (
        <CollapsibleTrigger
          data-testid="unused-settings-fold-trigger"
          className="group flex min-h-8 w-full items-center gap-1.5 rounded-xl border border-border/60 px-3 py-2 text-left text-row outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        >
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
          />
          <span className="shrink-0 whitespace-nowrap font-medium text-foreground">{title}</span>
          <span className="min-w-0 truncate text-muted-foreground">{hint}</span>
        </CollapsibleTrigger>
      ) : null}
      <CollapsiblePanel animate={false} className="overflow-visible">
        <div className={folded || userOpen ? "mt-5 flex flex-col gap-5 sm:gap-6" : "contents"}>
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
