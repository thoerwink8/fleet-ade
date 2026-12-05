import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type SessionUsage,
  type SessionUsageInput,
  type ThreadId,
  type ThreadUsage,
  type UsageBucket,
  type UsageSummary,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { refreshUsage, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope } from "./session";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess({
        connectionPhase: presentation.connection.phase,
        session: AsyncResult.getOrElse(sessionResult, () => null),
        hasSessionError: sessionResult._tag === "Failure",
      });
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected,
          ...access,
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        canReadDiagnostics: true,
        isConnected,
        error: result._tag === "Failure" ? "这台电脑无法报告用量。" : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: { readonly window: UsageSummaryInput; readonly merged: MergedUsage } | null;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

function deriveSelection(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(withoutProviders(selectedEnvironments, hiddenProviders)),
  };
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
): UsageView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
  const atom = usageByWindowAtom(windowKey);
  const environments = useAtomValue(atom);
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(() =>
    deriveSelection(environments, selectedEnvironmentIds, hiddenProviders),
  );
  let current = derived;
  if (
    derived.environments !== environments ||
    derived.selectedEnvironmentIds !== selectedEnvironmentIds ||
    derived.hiddenProviders !== hiddenProviders
  ) {
    current = deriveSelection(environments, selectedEnvironmentIds, hiddenProviders);
    setDerived(current);
  }
  const { selectedEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
    refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPending = answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
      })
    | null
  >(null);
  if (
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      lastAnswered.selection !== selectedEnvironmentIds ||
      lastAnswered.hidden !== hiddenProviders)
  ) {
    setLastAnswered({
      window: input,
      merged,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }
  const kept =
    lastAnswered?.selection === selectedEnvironmentIds && lastAnswered.hidden === hiddenProviders
      ? lastAnswered
      : null;
  const shown =
    answeredCount > 0
      ? { window: input, merged }
      : (kept ?? (isPending ? null : { window: input, merged }));

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

const EMPTY_SESSION_USAGE_ATOM = Atom.make<SessionUsage | null>(null).pipe(
  Atom.withLabel("web-usage:session:empty"),
);

const sessionUsageByKeyAtom = Atom.family((requestKey: string) =>
  Atom.make((get): SessionUsage | null => {
    const [environmentId, input] = JSON.parse(requestKey) as readonly [
      EnvironmentId,
      SessionUsageInput,
    ];
    if (input.sessions.length === 0) return null;
    const presentation = get(environmentPresentations.presentationsAtom).get(environmentId);
    if (!presentation) return null;
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    const access = resolveUsageAccess({
      connectionPhase: presentation.connection.phase,
      session: AsyncResult.getOrElse(sessionResult, () => null),
      hasSessionError: sessionResult._tag === "Failure",
    });
    if (!access.canReadDiagnostics) return null;
    const result = get(serverEnvironment.sessionUsage({ environmentId, input }));
    return AsyncResult.getOrElse(result, () => null);
  }).pipe(Atom.withLabel(`web-usage:session:${requestKey}`)),
);

/**
 * Reads USD cost and token totals for the active thread's native provider sessions, keeping the
 * last value for the same session key while refreshes are in flight and refreshing on `refreshKey`
 * changes.
 */
export function useThreadSessionUsage(
  environmentId: EnvironmentId | null,
  input: SessionUsageInput,
  refreshKey: string | null,
): SessionUsage | null {
  const sessionKey =
    environmentId === null || input.sessions.length === 0
      ? null
      : JSON.stringify([environmentId, input]);
  const liveUsage = useAtomValue(
    sessionKey === null ? EMPTY_SESSION_USAGE_ATOM : sessionUsageByKeyAtom(sessionKey),
  );
  const [retained, setRetained] = useState<{
    readonly key: string | null;
    readonly usage: SessionUsage | null;
  }>({ key: sessionKey, usage: liveUsage });
  if (retained.key !== sessionKey) {
    setRetained({ key: sessionKey, usage: liveUsage });
  } else if (liveUsage !== null && liveUsage !== retained.usage) {
    setRetained({ key: sessionKey, usage: liveUsage });
  }
  const usage = retained.key === sessionKey ? (liveUsage ?? retained.usage) : liveUsage;

  const previousRefreshRef = useRef<{
    readonly sessionKey: string | null;
    readonly refreshKey: string | null;
  }>({ sessionKey, refreshKey });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the sessionUsage registry atom when this thread's turn/context state advances
  useEffect(() => {
    const previous = previousRefreshRef.current;
    previousRefreshRef.current = { sessionKey, refreshKey };
    if (
      environmentId === null ||
      sessionKey === null ||
      previous.sessionKey !== sessionKey ||
      previous.refreshKey === refreshKey ||
      refreshKey === null ||
      !readEnvironmentScope(environmentId, AuthDiagnosticsReadScope)
    ) {
      return;
    }
    const [, parsedInput] = JSON.parse(sessionKey) as readonly [EnvironmentId, SessionUsageInput];
    appAtomRegistry.refresh(serverEnvironment.sessionUsage({ environmentId, input: parsedInput }));
  }, [environmentId, sessionKey, refreshKey]);

  return usage;
}

export interface ThreadUsageTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Changes when a turn ends; the totals are read again then, not on every token event. */
  readonly refreshKey: string;
}

const EMPTY_THREAD_USAGE_ATOM = Atom.make<ThreadUsage | null>(null).pipe(
  Atom.withLabel("web-usage:thread:empty"),
);

const threadUsageByKeyAtom = Atom.family((requestKey: string) =>
  Atom.make((get): ThreadUsage | null => {
    const [environmentId, threadId] = JSON.parse(requestKey) as readonly [EnvironmentId, ThreadId];
    const presentation = get(environmentPresentations.presentationsAtom).get(environmentId);
    if (presentation?.connection.phase !== "connected") return null;
    return AsyncResult.getOrElse(
      get(serverEnvironment.threadUsage({ environmentId, input: { threadId } })),
      () => null,
    );
  }).pipe(Atom.withLabel(`web-usage:thread:${requestKey}`)),
);

/** One thread's token and cost totals from the environment that owns it; null until answered. */
export function useThreadUsage(target: ThreadUsageTarget | null): ThreadUsage | null {
  const requestKey =
    target === null ? null : JSON.stringify([target.environmentId, target.threadId]);
  const usage = useAtomValue(
    requestKey === null ? EMPTY_THREAD_USAGE_ATOM : threadUsageByKeyAtom(requestKey),
  );
  const refreshKey = target?.refreshKey ?? null;
  const previousRef = useRef({ requestKey, refreshKey });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the environment again when a turn ends, outside React
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { requestKey, refreshKey };
    if (
      target === null ||
      previous.requestKey !== requestKey ||
      previous.refreshKey === refreshKey ||
      !readEnvironmentScope(target.environmentId, AuthOrchestrationReadScope)
    ) {
      return;
    }
    appAtomRegistry.refresh(
      serverEnvironment.threadUsage({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      }),
    );
  }, [target, requestKey, refreshKey]);
  return usage;
}
