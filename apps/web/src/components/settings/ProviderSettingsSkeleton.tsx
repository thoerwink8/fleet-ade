import { Skeleton } from "../ui/skeleton";
import { SettingsPageContainer } from "./settingsLayout";

const LIST_ROWS = ["a", "b", "c", "d", "e"] as const;
const DETAIL_ROWS = ["a", "b", "c"] as const;

/** Stands in for the agents list and its detail while the computer's settings load. */
export function ProviderSettingsSkeleton() {
  return (
    <SettingsPageContainer>
      <div role="status" aria-busy="true" aria-label="正在加载智能体设置" className="space-y-3">
        <Skeleton shape="pill" className="h-5 w-20" />
        <div className="flex min-h-80 overflow-hidden rounded-xl border border-border/60">
          <div className="w-1/3 min-w-40 space-y-4 border-e border-border/60 p-4">
            {LIST_ROWS.map((row) => (
              <div key={row} className="flex items-center gap-3">
                <Skeleton className="size-5 shrink-0" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton shape="pill" className="h-3.5 w-24" />
                  <Skeleton shape="pill" className="h-3 w-14" />
                </div>
              </div>
            ))}
          </div>
          <div className="min-w-0 flex-1 space-y-5 p-4">
            <Skeleton shape="pill" className="h-5 w-32" />
            {DETAIL_ROWS.map((row) => (
              <div key={row} className="space-y-1.5">
                <Skeleton shape="pill" className="h-3.5 w-28" />
                <Skeleton shape="pill" className="h-3 w-full max-w-xs" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </SettingsPageContainer>
  );
}
