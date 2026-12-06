import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledThreads,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  BotId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedThreadLineage,
  isLiveSubagentShell,
  isNestedSessionThread,
  isOlderSettledThreadShell,
  OrchestrationProjectShell as ProjectShellSchema,
  OrchestrationV2ThreadShell as ThreadShellSchema,
} from "@t3tools/contracts";
import { turnItemCanChangeUserWait } from "@t3tools/shared/agentAwareness";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off - a synchronous digest of a few project rows.
import * as NodeCrypto from "node:crypto";
import type * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { bufferLatestLiveStream } from "./LiveStreamBudget.ts";
import type { ActiveShellIndexEntry } from "./ProjectionStore.ts";

type ShellDelta = Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>;

// Replaying each intervening event costs a shell refetch; past this gap a
// single O(active-threads) snapshot is cheaper and bounded.
const SHELL_RESUME_MAX_GAP = 1_000;
// Row counts do not bound large tool payloads; sum stored JSON bytes in SQL and snapshot above budget.
const SHELL_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * Whether the events after a shell cursor can be replayed. The socket resume and the HTTP
 * snapshot's `resumeFrom` ask the same question, so a client the route tells to resume is not
 * refused by the socket.
 */
export const canResumeShellFrom = Effect.fnUntraced(function* (
  events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats"
  >,
  afterSequence: number,
  headSequence: number,
) {
  // A cursor at the head missed nothing, even where pruning has passed the head.
  if (afterSequence === headSequence) return true;
  const replayGap = headSequence - afterSequence;
  if (replayGap < 0 || replayGap > SHELL_RESUME_MAX_GAP) return false;
  if (afterSequence < (yield* events.prunedThroughSequence)) return false;
  const stats = yield* events.getReplayStats({ afterSequence, throughSequence: headSequence });
  if (stats.rawPayloadBytes > SHELL_REPLAY_PAYLOAD_BUDGET_BYTES) {
    yield* Effect.logDebug("orchestration replay replaced by snapshot", {
      afterSequence,
      headSequence,
      replayGap,
      eventCount: stats.eventCount,
      payloadBytes: stats.rawPayloadBytes,
      payloadBudgetBytes: SHELL_REPLAY_PAYLOAD_BUDGET_BYTES,
    });
    return false;
  }
  return true;
});

/**
 * Answers a client that asks for the shell with the cursor of the rows it holds: `resumable`
 * when the socket can replay from that cursor, so the client keeps its rows, else the snapshot.
 */
export const loadShellUnlessResumable = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats" | "latestApplicationSequence"
  >;
  readonly resumeFrom: number | undefined;
  readonly loadSnapshot: Effect.Effect<A, E, R>;
}) {
  if (
    input.resumeFrom !== undefined &&
    (yield* canResumeShellFrom(
      input.events,
      input.resumeFrom,
      yield* input.events.latestApplicationSequence,
    ))
  ) {
    return { resumable: true as const };
  }
  return yield* input.loadSnapshot;
});

/**
 * Names the repository identities a list of project shells carries. A client sends back the one
 * its HTTP snapshot had, and a resume that computes the same one skips its marked snapshot.
 */
export function projectIdentitiesDigest(
  projects: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "repositoryIdentity">>,
): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const project of projects) {
    hash.update(JSON.stringify([project.id, project.repositoryIdentity ?? null]));
  }
  return hash.digest("base64url");
}

/**
 * The resolved roots a resume sends. A client that names the current identities holds them
 * already, but it keeps a cached identity over an absent one, so a root resolved to no identity
 * still goes out.
 */
export function resumeIdentityRoots(input: {
  readonly projects: ReadonlyArray<
    Pick<OrchestrationProjectShell, "id" | "workspaceRoot" | "repositoryIdentity">
  >;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
  readonly knownProjectIdentities: string | undefined;
}): ReadonlyArray<string> {
  if (input.knownProjectIdentities !== projectIdentitiesDigest(input.projects)) {
    return input.resolvedRepositoryIdentityRoots;
  }
  const withoutIdentity = new Set(
    input.projects.flatMap((project) =>
      project.repositoryIdentity == null ? [project.workspaceRoot] : [],
    ),
  );
  return input.resolvedRepositoryIdentityRoots.filter((root) => withoutIdentity.has(root));
}

/** Snapshots, synchronization, and enrichment markers must bypass full-state coalescing. */
export const bufferShellLiveStream = <E, R>(
  source: Stream.Stream<ShellDelta, E, R>,
  limits?: { readonly maxItems?: number; readonly maxSerializedBytes?: number },
) =>
  bufferLatestLiveStream(
    source,
    (item) => {
      switch (item.kind) {
        case "project.updated":
          return `project:${item.project.id}`;
        case "project.removed":
          return `project:${item.projectId}`;
        case "thread.updated":
          // Kept apart, so a refresh never replaces the item that moves the cursor.
          return `thread${item.refresh === true ? "-refresh" : ""}:${item.location}:${item.thread.id}`;
        case "thread.removed":
          return `thread:${item.location}:${item.threadId}`;
      }
    },
    limits,
  );

function buildActiveShellSnapshot(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: OrchestrationV2ThreadShellSnapshot;
  readonly snapshotSequence: number;
}): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: input.threads.schemaVersion,
    snapshotSequence: input.snapshotSequence,
    projects: input.projects,
    threads: input.threads.threads,
    archivedThreads: [],
  };
}

type ShellTrimRow = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt"
> & { readonly hasRemoteTasks?: boolean };

/**
 * What a subscriber's trims read across every active row. Computed from full shells or from the
 * store's index, so a snapshot read only for the rows it sends trims the same way.
 */
interface ShellTrimFacts {
  readonly subagentParentIds: ReadonlySet<string>;
  readonly subagentThreadIds: Set<string>;
  /** Only the store's index knows these; shells alone leave it empty. */
  readonly remoteTaskParentIds: ReadonlySet<string>;
  /** Undefined when no thread is settled, so none is older. */
  readonly olderSettledBeforeMs: number | undefined;
  readonly olderSettledCounts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
}

const NEWEST_SETTLED_KEPT = 25;

function shellTrimFacts(rows: ReadonlyArray<ShellTrimRow>): ShellTrimFacts {
  const subagentParentIds = new Set<string>();
  const subagentThreadIds = new Set<string>();
  const remoteTaskParentIds = new Set<string>();
  const settledTimes: Array<number> = [];
  for (const row of rows) {
    if (row.hasRemoteTasks === true) remoteTaskParentIds.add(row.id);
    if (row.lineage.relationshipToParent === "subagent") {
      subagentThreadIds.add(row.id);
      if (row.lineage.parentThreadId) subagentParentIds.add(row.lineage.parentThreadId);
    } else if (
      isListedThreadLineage(row.lineage) &&
      row.settledOverride === "settled" &&
      row.settledAt !== null
    ) {
      settledTimes.push(DateTime.toEpochMillis(row.settledAt));
    }
  }
  settledTimes.sort((left, right) => right - left);
  // With fewer than 25, the oldest one is the cut, so nothing is older.
  const olderSettledBeforeMs = settledTimes[NEWEST_SETTLED_KEPT - 1] ?? settledTimes.at(-1);
  const counts = new Map<ProjectId, number>();
  if (olderSettledBeforeMs !== undefined) {
    for (const row of rows) {
      if (isOlderSettledThreadShell(row, olderSettledBeforeMs)) {
        counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
      }
    }
  }
  return {
    subagentParentIds,
    subagentThreadIds,
    remoteTaskParentIds,
    olderSettledBeforeMs,
    olderSettledCounts: Array.from(counts, ([projectId, count]) => ({ projectId, count })),
  };
}

function hiddenChildAncestorIds(
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "lineage">>,
) {
  const ancestorIds = new Set<string>();
  for (const thread of threads) {
    if (isListedThreadLineage(thread.lineage)) continue;
    if (thread.lineage.parentThreadId !== null) ancestorIds.add(thread.lineage.parentThreadId);
    ancestorIds.add(thread.lineage.rootThreadId);
  }
  return ancestorIds;
}

function omitIdleSubagentShellsWith(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  facts: Pick<ShellTrimFacts, "subagentParentIds" | "remoteTaskParentIds">,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return threads.filter(
    (thread) =>
      thread.lineage.relationshipToParent !== "subagent" ||
      isLiveSubagentShell(thread) ||
      facts.subagentParentIds.has(thread.id) ||
      facts.remoteTaskParentIds.has(thread.id),
  );
}

function omitOlderSettledShellsWith(
  input: {
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly snapshotSequence: number;
    readonly now: DateTime.Utc;
  },
  facts: Pick<
    ShellTrimFacts,
    "olderSettledBeforeMs" | "olderSettledCounts" | "remoteTaskParentIds"
  >,
): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly olderSettled: OrchestrationV2OlderSettledThreads;
} {
  const nowMs = DateTime.toEpochMillis(input.now);
  const beforeMs = facts.olderSettledBeforeMs ?? nowMs;
  const ancestorIds = hiddenChildAncestorIds(input.threads);
  const threads = input.threads.filter(
    (thread) =>
      !isOlderSettledThreadShell(thread, beforeMs) ||
      thread.commander === true ||
      thread.pinnedAt != null ||
      (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
      isLiveSubagentShell(thread) ||
      ancestorIds.has(thread.id) ||
      facts.remoteTaskParentIds.has(thread.id),
  );
  return {
    threads,
    olderSettled: {
      before: DateTime.formatIso(DateTime.makeUnsafe(beforeMs)),
      asOfSequence: input.snapshotSequence,
      counts: facts.olderSettledCounts,
    },
  };
}

/**
 * Clients that opt in read idle subagent children from their thread family; a parent's
 * `nestedSessionCount` counts the ones a list nests. A child stays while it is live or the parent
 * of another child, so the request and working walks over shell rows never meet a gap in a nested
 * chain. It also stays as the parent of a task in a linked environment, whose clients nest it.
 */
export function omitIdleSubagentShells(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return omitIdleSubagentShellsWith(threads, shellTrimFacts(threads));
}

/**
 * The active rows a shell subscriber gets, and the subagent ids whose transcript events its stream
 * drops. The ids come from every row, so an omitted child that wakes keeps that filter.
 */
export function activeShellRowsForSubscriber(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  omitIdleSubagents: boolean,
): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly subagentThreadIds: Set<string>;
} {
  const facts = shellTrimFacts(threads);
  return {
    threads: omitIdleSubagents ? omitIdleSubagentShellsWith(threads, facts) : threads,
    subagentThreadIds: facts.subagentThreadIds,
  };
}

/**
 * Opted-in snapshots keep the 25 newest settled top-level threads (and ties) and count the rest per
 * project in `olderSettled`; clients page them with `getOlderSettledThreads`. Older rows stay while
 * pinned, snoozed, live, above a kept subagent or side chat, or the parent of a task in a linked
 * environment, so walks over shell rows and other environments' tasks still find them.
 */
export function omitOlderSettledShells(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly snapshotSequence: number;
  readonly now: DateTime.Utc;
}): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly olderSettled: OrchestrationV2OlderSettledThreads;
} {
  return omitOlderSettledShellsWith(input, shellTrimFacts(input.threads));
}

interface ShellSubscriberOptions {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
}

function trimShellSnapshot(
  base: OrchestrationV2ShellSnapshot,
  facts: ShellTrimFacts,
  options: ShellSubscriberOptions & { readonly now: DateTime.Utc },
): OrchestrationV2ShellSnapshot {
  const threads = options.omitIdleSubagents
    ? omitIdleSubagentShellsWith(base.threads, facts)
    : base.threads;
  if (!options.omitOlderSettled) return { ...base, threads };
  const older = omitOlderSettledShellsWith(
    { threads, snapshotSequence: base.snapshotSequence, now: options.now },
    facts,
  );
  return { ...base, threads: older.threads, olderSettled: older.olderSettled };
}

/**
 * The threads whose shells a trimmed snapshot can contain: a superset of what the trims keep, so
 * trimming the shells read for these ids gives the snapshot trimming every shell would.
 */
function shellSubscriberThreadIds(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  options: ShellSubscriberOptions,
): ReadonlyArray<ThreadId> {
  const facts = shellTrimFacts(index);
  const subagents = index.filter(
    (entry) =>
      entry.lineage.relationshipToParent === "subagent" &&
      (!options.omitIdleSubagents ||
        entry.mayBeLive ||
        entry.hasRemoteTasks ||
        facts.subagentParentIds.has(entry.id)),
  );
  const ancestorIds = hiddenChildAncestorIds([
    ...subagents,
    ...index.filter((entry) => entry.lineage.sideChat === true),
  ]);
  const keptSubagentIds = new Set(subagents.map((entry) => entry.id));
  const beforeMs = facts.olderSettledBeforeMs;
  return index.flatMap((entry) =>
    entry.lineage.relationshipToParent === "subagent"
      ? keptSubagentIds.has(entry.id)
        ? [entry.id]
        : []
      : !options.omitOlderSettled ||
          beforeMs === undefined ||
          !isOlderSettledThreadShell(entry, beforeMs) ||
          entry.commander === true ||
          entry.pinnedAt != null ||
          entry.snoozedUntil != null ||
          entry.mayBeLive ||
          entry.hasRemoteTasks ||
          ancestorIds.has(entry.id)
        ? [entry.id]
        : [],
  );
}

/**
 * A subscriber's active shell snapshot, read like `loadShellSnapshotParts`. With an opt-in, the
 * store's index decides which shells to read, so threads the trims drop are never built.
 */
export const loadSubscriberShellSnapshot = Effect.fn("ShellStream.loadSubscriberShellSnapshot")(
  function* <E1, E2, E3, E4, E5>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly listShellIndex: Effect.Effect<ReadonlyArray<ActiveShellIndexEntry>, E1>;
    readonly readThreads: (
      threadIds: ReadonlyArray<ThreadId> | undefined,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E3>, E2>;
    readonly listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, E4>;
    readonly latestSequence: Effect.Effect<number, E5>;
    readonly options: ShellSubscriberOptions;
  }) {
    const trims = input.options.omitIdleSubagents || input.options.omitOlderSettled;
    const read = yield* input.sql
      .withTransaction(
        Effect.gen(function* () {
          const index = trims ? yield* input.listShellIndex : null;
          return {
            index,
            decodeThreads: yield* input.readThreads(
              index === null ? undefined : shellSubscriberThreadIds(index, input.options),
            ),
            projects: yield* input.listProjects,
            snapshotSequence: yield* input.latestSequence,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
    const base = buildActiveShellSnapshot({
      projects: read.projects,
      threads: yield* read.decodeThreads,
      snapshotSequence: read.snapshotSequence,
    });
    const facts = shellTrimFacts(read.index ?? base.threads);
    return {
      snapshot: trimShellSnapshot(base, facts, { ...input.options, now: yield* DateTime.now }),
      subagentThreadIds: facts.subagentThreadIds,
    };
  },
);

/**
 * One transaction covers the reads so they agree; the threads are decoded after it commits,
 * because the server shares one SQLite connection and decoding a large shell takes longer than
 * reading it.
 */
export const loadShellSnapshotParts = Effect.fn("ShellStream.loadShellSnapshotParts")(function* <
  E1,
  E2,
  E3,
  E4,
>(input: {
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E2>, E1>;
  readonly listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, E3>;
  readonly latestSequence: Effect.Effect<number, E4>;
}) {
  const read = yield* input.sql
    .withTransaction(
      Effect.all({
        decodeThreads: input.readThreads,
        projects: input.listProjects,
        snapshotSequence: input.latestSequence,
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
  return {
    projects: read.projects,
    threads: yield* read.decodeThreads,
    snapshotSequence: read.snapshotSequence,
  };
});

/** A page of older settled threads, read and decoded like `loadShellSnapshotParts`. */
export const loadOlderSettledThreadsPage = Effect.fn("ShellStream.loadOlderSettledThreadsPage")(
  function* <E1, E2, E3, E4>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly listThreads: Effect.Effect<
      {
        readonly threadIds: ReadonlyArray<ThreadId>;
        readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
      },
      E1
    >;
    readonly readThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E3>, E2>;
    readonly latestSequence: Effect.Effect<number, E4>;
  }) {
    const read = yield* input.sql
      .withTransaction(
        Effect.gen(function* () {
          const listed = yield* input.listThreads;
          return {
            listed,
            decodeThreads:
              listed.threadIds.length === 0 ? null : yield* input.readThreads(listed.threadIds),
            snapshotSequence: yield* input.latestSequence,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
    const threads = read.decodeThreads === null ? [] : (yield* read.decodeThreads).threads;
    const order = new Map(read.listed.threadIds.map((threadId, index) => [threadId, index]));
    return {
      snapshotSequence: read.snapshotSequence,
      threads: threads.toSorted((left, right) => order.get(left.id)! - order.get(right.id)!),
      counts: read.listed.counts,
    };
  },
);

export type ShellApplicationEvent =
  | Pick<
      Extract<ApplicationStoredEvent, { readonly aggregateKind: "project" }>,
      "aggregateKind" | "aggregateId" | "type" | "sequence"
    >
  | {
      readonly sequence: number;
      readonly event: Pick<OrchestrationV2StoredEvent["event"], "threadId">;
      /** Set on a held action's event: its card sits on the shell of the bot's current thread. */
      readonly heldActionBotId?: BotId;
      /** Set when the event changes how many nested sessions this other thread's shell counts. */
      readonly nestedSessionParentId?: ThreadId;
      /** A shell read again for an event on another thread; see the stream item's `refresh`. */
      readonly refresh?: true;
    };

type ShellThreadEvent = Extract<ShellApplicationEvent, { readonly event: unknown }>;

const shellRefreshFor = (stored: ShellThreadEvent, threadId: ThreadId): ShellThreadEvent => ({
  sequence: stored.sequence,
  event: { threadId },
  refresh: true,
});

/** Focused subagents receive these updates through their thread subscription. */
export function shouldPublishShellApplicationEvent(
  stored: ApplicationStoredEvent,
  subagentThreadIds: Set<string>,
): boolean {
  if ("aggregateKind" in stored) return true;
  const { event } = stored;
  if (event.type === "thread.created") {
    if (event.payload.lineage.relationshipToParent === "subagent") {
      subagentThreadIds.add(event.threadId);
    }
    return true;
  }
  if (event.type === "thread.deleted") {
    // Replay and the live tail overlap; keep known IDs so late events stay filtered.
    return true;
  }
  if (event.type === "turn-item.updated" && turnItemCanChangeUserWait(event.payload)) {
    return true;
  }
  return !(
    subagentThreadIds.has(event.threadId) &&
    (event.type === "node.updated" ||
      event.type === "turn-item.updated" ||
      event.type === "provider-turn.updated" ||
      event.type === "message.updated")
  );
}

function nestedSessionParentId(event: OrchestrationV2StoredEvent["event"]): ThreadId | null {
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.restored":
      if (isNestedSessionThread(event.payload)) return event.payload.lineage.parentThreadId;
      // A session an agent created is counted by its creator's shell too.
      return isListedThreadLineage(event.payload.lineage)
        ? (event.payload.creatorThreadId ?? null)
        : null;
    default:
      return null;
  }
}

/** Shell updates refetch an aggregate; drop transcript bodies before retaining an event. */
export function toShellApplicationEvent(stored: ApplicationStoredEvent): ShellApplicationEvent {
  if ("aggregateKind" in stored) {
    return {
      aggregateKind: stored.aggregateKind,
      aggregateId: stored.aggregateId,
      type: stored.type,
      sequence: stored.sequence,
    };
  }
  const parentId = nestedSessionParentId(stored.event);
  return {
    sequence: stored.sequence,
    event: { threadId: stored.event.threadId },
    ...(stored.event.type === "bot.action-held"
      ? { heldActionBotId: stored.event.payload.botId }
      : {}),
    ...(parentId === null ? {} : { nestedSessionParentId: parentId }),
  };
}

/**
 * A nested session's lifecycle events sit on its own thread, but its parent's shell counts it, so
 * the parent's shell is refreshed ahead of them.
 */
export function withNestedSessionParentRefreshes(
  events: ReadonlyArray<ShellApplicationEvent>,
): ReadonlyArray<ShellApplicationEvent> {
  return events.flatMap((stored): ReadonlyArray<ShellApplicationEvent> =>
    "aggregateKind" in stored || stored.nestedSessionParentId === undefined
      ? [stored]
      : [shellRefreshFor(stored, stored.nestedSessionParentId), stored],
  );
}

/**
 * A held action's events sit on the thread it came from, but its card is on the shell of the
 * thread the bot works on now. After a rotation those differ, so the current thread's shell is
 * refreshed ahead of them.
 */
export const withHeldActionShellRefreshes = Effect.fnUntraced(function* <
  A extends ShellApplicationEvent,
  E,
>(events: ReadonlyArray<A>, currentThreadOf: (botId: BotId) => Effect.Effect<ThreadId | null, E>) {
  const expanded: Array<ShellApplicationEvent> = [];
  for (const stored of events) {
    if (!("aggregateKind" in stored) && stored.heldActionBotId !== undefined) {
      const current = yield* currentThreadOf(stored.heldActionBotId);
      if (current !== null && current !== stored.event.threadId) {
        expanded.push(shellRefreshFor(stored, current));
      }
    }
    expanded.push(stored);
  }
  return expanded;
});

export function coalesceShellApplicationEvents<A extends ShellApplicationEvent>(
  events: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const isRefresh = (stored: A) => !("aggregateKind" in stored) && stored.refresh === true;
  const latestByAggregate = new Map<string, A>();
  for (const stored of events) {
    const key =
      "aggregateKind" in stored
        ? `project:${stored.aggregateId}`
        : `thread:${stored.event.threadId}`;
    const held = latestByAggregate.get(key);
    // A thread's own event reads the same shell and moves the cursor, so its refresh adds nothing.
    if (isRefresh(stored) && held !== undefined && !isRefresh(held)) continue;
    latestByAggregate.set(key, stored);
  }
  // A refresh goes ahead of its event's own item: a client cut off between the two is behind
  // that event, so a resume sends both again.
  return Array.from(latestByAggregate.values()).sort(
    (left, right) =>
      left.sequence - right.sequence || Number(isRefresh(right)) - Number(isRefresh(left)),
  );
}

/** Emit the authoritative initial snapshot before marked enrichment. */
export function composeShellStreamWithEnrichment<A, E, R, A2, E2, R2, A3, E3, R3>(input: {
  readonly initial: Stream.Stream<A, E, R>;
  readonly tail: Stream.Stream<A2, E2, R2>;
  readonly enrichment: Stream.Stream<A3, E3, R3>;
}): Stream.Stream<A | A2 | A3, E | E2 | E3, R | R2 | R3> {
  const merged = Stream.fromPull(
    Effect.gen(function* () {
      const output = yield* Queue.bounded<
        {
          readonly items: Arr.NonEmptyReadonlyArray<A2 | A3>;
          readonly acknowledged?: Deferred.Deferred<void>;
        },
        E2 | E3 | Cause.Done
      >(0);
      yield* Effect.addFinalizer(() => Queue.shutdown(output));
      let remaining = 2;
      const drain = (effect: Effect.Effect<void, E2 | E3, R2 | R3>) =>
        effect.pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isFailure(exit)
              ? Queue.failCause(output, exit.cause)
              : --remaining === 0
                ? Queue.end(output)
                : Effect.void,
          ),
          Effect.forkScoped,
        );
      yield* drain(
        input.tail.pipe(
          Stream.runForEachArray((items) =>
            Effect.gen(function* () {
              const acknowledged = yield* Deferred.make<void>();
              yield* Queue.offer(output, { items, acknowledged });
              yield* Deferred.await(acknowledged);
            }),
          ),
        ),
      );
      // Keep draining the sliding enrichment subscription after each handoff,
      // as Stream.merge does, while only the budgeted tail waits for an ACK.
      yield* drain(
        input.enrichment.pipe(Stream.runForEachArray((items) => Queue.offer(output, { items }))),
      );
      let previous: Deferred.Deferred<void> | undefined;
      // Stream.merge pulls ahead after handing off each batch. Wait for the next
      // downstream pull so shell delivery keeps that batch charged until its RPC ACK.
      return Effect.gen(function* () {
        if (previous) yield* Deferred.succeed(previous, undefined);
        const next = yield* Queue.take(output);
        previous = next.acknowledged;
        return next.items;
      });
    }),
  ).pipe(Stream.scoped);
  return Stream.concat(input.initial, merged);
}

const sameProjects = Schema.toEquivalence(Schema.Array(ProjectShellSchema));

export function dedupeShellEnrichment<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    let previous:
      | {
          readonly projects: ReadonlyArray<OrchestrationProjectShell>;
          readonly roots: ReadonlySet<string>;
        }
      | undefined;
    return stream.pipe(
      Stream.filter((item) => {
        if (item.kind !== "snapshot") {
          if (item.kind === "project.updated" || item.kind === "project.removed")
            previous = undefined;
          return true;
        }
        if (
          item.resolvedRepositoryIdentityRoots === undefined ||
          item.snapshot.threads.length > 0 ||
          item.snapshot.archivedThreads.length > 0
        ) {
          previous = undefined;
          return true;
        }
        const roots = new Set(item.resolvedRepositoryIdentityRoots);
        const prior = previous;
        if (
          prior !== undefined &&
          roots.size === prior.roots.size &&
          [...roots].every((root) => prior.roots.has(root)) &&
          sameProjects(prior.projects, item.snapshot.projects)
        )
          return false;
        previous = { projects: item.snapshot.projects, roots };
        return true;
      }),
    );
  });
}

export function shellStreamItemFromEnrichmentRefresh(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly changes: ReadonlyArray<{ readonly workspaceRoot: string }>;
}): Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const resolvedRepositoryIdentityRoots = [
    ...new Set(input.changes.map((change) => change.workspaceRoot)),
  ];
  return {
    kind: "snapshot",
    snapshot: {
      ...input.snapshot,
      projects: input.snapshot.projects.filter((project) =>
        resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
      ),
      threads: [],
      archivedThreads: [],
    },
    resolvedRepositoryIdentityRoots,
  };
}

/**
 * What a window that shows one thread keeps of the shell: that thread and the threads sharing its
 * `lineage.rootThreadId`, with every project. A thread the family does not name is never sent, so
 * the window's shell traffic follows its own thread, not the whole computer.
 */
export function scopeShellStreamToThreadFamily<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
  scope: {
    readonly threadId: ThreadId;
    readonly rootThreadId: ThreadId | null;
    /**
     * Family threads the window already holds. A resumed stream sends no snapshot, so without
     * these a removal of one of them would be taken for a thread the window never saw.
     */
    readonly knownThreadIds?: Iterable<ThreadId>;
  },
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    const sent = new Set<ThreadId>(scope.knownThreadIds ?? []);
    const inFamily = (thread: Pick<OrchestrationV2ThreadShell, "id" | "lineage">) =>
      thread.id === scope.threadId ||
      (scope.rootThreadId !== null && thread.lineage.rootThreadId === scope.rootThreadId);
    return stream.pipe(
      Stream.filterMap((item): Result.Result<OrchestrationV2ShellStreamItem, void> => {
        switch (item.kind) {
          case "snapshot": {
            const threads = item.snapshot.threads.filter(inFamily);
            for (const thread of threads) sent.add(thread.id);
            return Result.succeed({
              ...item,
              snapshot: {
                ...item.snapshot,
                threads,
                archivedThreads: item.snapshot.archivedThreads.filter(inFamily),
              },
            });
          }
          case "thread.updated":
            if (!inFamily(item.thread)) return Result.failVoid;
            sent.add(item.thread.id);
            return Result.succeed(item);
          case "thread.removed":
            return sent.delete(item.threadId) || item.threadId === scope.threadId
              ? Result.succeed(item)
              : Result.failVoid;
          default:
            return Result.succeed(item);
        }
      }),
    );
  });
}

/**
 * Lets a scoped window's shell stream see only the events that can touch its family, before any
 * of them is projected into a shell: an event on another thread costs a shell read for nothing.
 * Project events pass. A thread created into the family is remembered, so its later events pass.
 */
export function makeThreadFamilyEventFilter(scope: {
  readonly threadId: ThreadId;
  readonly rootThreadId: ThreadId | null;
  readonly knownThreadIds: Iterable<ThreadId>;
}): (stored: ApplicationStoredEvent) => boolean {
  const family = new Set<ThreadId>([scope.threadId, ...scope.knownThreadIds]);
  return (stored) => {
    if ("aggregateKind" in stored) return true;
    const { event } = stored;
    if (event.type === "thread.created") {
      if (
        event.threadId === scope.threadId ||
        (scope.rootThreadId !== null && event.payload.lineage.rootThreadId === scope.rootThreadId)
      ) {
        family.add(event.threadId);
        return true;
      }
      return false;
    }
    return family.has(event.threadId);
  };
}

export function shellStreamItemsFromInitialSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  const authoritative = {
    kind: "snapshot" as const,
    snapshot: input.snapshot,
  };
  if (input.resolvedRepositoryIdentityRoots.length === 0) {
    return [authoritative];
  }
  return [
    authoritative,
    {
      kind: "snapshot" as const,
      snapshot: {
        ...input.snapshot,
        projects: input.snapshot.projects.filter((project) =>
          input.resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
        ),
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [...new Set(input.resolvedRepositoryIdentityRoots)],
    },
  ];
}

export function shellStreamItemsFromResumeSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  return shellStreamItemsFromInitialSnapshot(input).filter(
    (item) => item.resolvedRepositoryIdentityRoots !== undefined,
  );
}

const sameThreadShell = Schema.toEquivalence(ThreadShellSchema);

const UNCHANGED_THREAD_SHELL_RESEND_MS = 5_000;

/** Resend unchanged shells after UNCHANGED_THREAD_SHELL_RESEND_MS so skipped deltas cannot leave resume cursors behind. */
export function skipUnchangedThreadShells<A extends OrchestrationV2ShellStreamItem, E, R>(
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E, R> {
  return Stream.suspend(() => {
    const lastSent = new Map<
      OrchestrationV2ThreadShell["id"],
      { readonly thread: OrchestrationV2ThreadShell; readonly sentAt: number }
    >();
    return stream.pipe(
      Stream.filterEffect((item) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (item.kind === "thread.removed") {
            lastSent.delete(item.threadId);
            return true;
          }
          if (item.kind !== "thread.updated") return true;
          const previous = lastSent.get(item.thread.id);
          if (
            previous !== undefined &&
            now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS &&
            sameThreadShell(
              { ...item.thread, updatedAt: previous.thread.updatedAt },
              previous.thread,
            )
          ) {
            return false;
          }
          lastSent.set(item.thread.id, { thread: item.thread, sentAt: now });
          return true;
        }),
      ),
    );
  });
}

/** Null for a refresh of a thread that is no longer listed: its own events removed its row. */
export function shellStreamItemFromThreadShell(input: {
  readonly stored: ShellThreadEvent;
  readonly shell: OrchestrationV2ThreadShell | null;
}): Extract<
  OrchestrationV2ShellStreamItem,
  { readonly kind: "thread.updated" | "thread.removed" }
> | null {
  if (input.stored.refresh === true) {
    return input.shell === null || input.shell.archivedAt !== null || input.shell.deletedAt !== null
      ? null
      : {
          kind: "thread.updated",
          sequence: input.stored.sequence,
          location: "active",
          thread: input.shell,
          refresh: true,
        };
  }
  if (input.shell !== null) {
    if (input.shell.archivedAt !== null) {
      return {
        kind: "thread.removed",
        sequence: input.stored.sequence,
        location: "active",
        threadId: input.shell.id,
      };
    }
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      location: "active",
      thread: input.shell,
    };
  }

  return {
    kind: "thread.removed",
    sequence: input.stored.sequence,
    location: "active",
    threadId: input.stored.event.threadId,
  };
}
