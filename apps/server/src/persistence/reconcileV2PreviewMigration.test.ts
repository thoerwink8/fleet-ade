import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";

const seedPreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 52 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "53_OrchestrationV2": OrchestrationV2 }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_legacy_imports
      (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count)
    VALUES ('preview-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42)
  `;
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-09-15 00:00:00' WHERE migration_id = 53
  `;
});

describe("V2 preview upgrade", () => {
  it.effect("preserves pipeline runs while allowing unknown cost with known input", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 91 });
      yield* sql`INSERT INTO pipeline_runs
        (id, repository, issue_number, title, status, updated_at, renewed_once)
        VALUES (28, 'owner/repo', 28, 'trial', 'session', '2026-01-01', 1)`;
      const before = yield* sql`SELECT * FROM pipeline_runs`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [92, "PipelineSessionUsage"],
        [93, "PipelineInconclusiveReason"],
        [94, "PipelineRunMetrics"],
        [95, "PipelineNotify"],
        [96, "PipelineCandidatesExhausted"],
        [97, "PipelineDailyBrief"],
        [98, "PipelineRunClaimToken"],
        [99, "PipelineRunController"],
        [100, "CommandReceiptResult"],
        [101, "AuthPeerEnvironmentBinding"],
        [102, "ChildSessionSummary"],
        [103, "ProjectionThreadMessagePreview"],
        [104, "CommandAssistState"],
        [105, "ChildSessionSummaryRemote"],
        [106, "ScheduledTaskPendingDeletes"],
        [107, "ThreadTrash"],
        [108, "Bots"],
        [109, "RetireOrphanBots"],
        [110, "ScheduledTaskBotId"],
        [111, "ChildSessionSummaryAgent"],
        [112, "ProviderTurnUsage"],
        [113, "PurgeThreadRecords"],
        [114, "ChildSessionSummaryPullRequest"],
        [115, "BotHeldActions"],
        [116, "QueuedTurnInputIndexJsonValid"],
        [117, "TurnItemMessageOrdinalIndex"],
        [118, "ThreadCreatorIndex"],
        [119, "NodeCheckpointScopeIndex"],
      ]);
      const after = yield* sql`SELECT * FROM pipeline_runs`;
      assert.deepStrictEqual(
        after.map((row) => {
          const {
            commit_note: _commitNote,
            ci_queue_note: _ciQueueNote,
            notified_reason: _notifiedReason,
            notify_note: _notifyNote,
            claim_token: _claimToken,
            controller_thread_id: _controllerThreadId,
            accepted_head_sha: _acceptedHeadSha,
            controller_verdict: _controllerVerdict,
            ...rest
          } = row;
          return rest;
        }),
        before,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT commit_note, ci_queue_note, notified_reason, notify_note, claim_token,
          controller_thread_id, accepted_head_sha, controller_verdict FROM pipeline_runs WHERE id = 28`,
        [
          {
            commit_note: null,
            ci_queue_note: null,
            notified_reason: null,
            notify_note: null,
            claim_token: null,
            controller_thread_id: null,
            accepted_head_sha: null,
            controller_verdict: null,
          },
        ],
      );
      yield* sql`UPDATE pipeline_runs SET input_tokens = 11 WHERE id = 28`;
      assert.deepStrictEqual(
        yield* sql`SELECT input_tokens, converted_cost, renewed_once FROM pipeline_runs`,
        [{ input_tokens: 11, converted_cost: null, renewed_once: 1 }],
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`INSERT INTO pipeline_runs
        (repository, issue_number, title, status, updated_at)
        VALUES ('owner/repo', 28, 'duplicate', 'claimed', '2026-01-01')`),
        ),
      );
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(sql`UPDATE pipeline_runs SET usage_note = '读不到' WHERE id = 28`),
        ),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "ProjectionMessageSearchText"],
        [82, "TurnItemConversationIndex"],
        [83, "CommandReadIndexes"],
        [84, "LastExecutedRunIndex"],
        [85, "TurnItemCounts"],
        [86, "QueuedTurnInputIndex"],
        [87, "ProjectionProjectsCustomTitle"],
        [88, "TurnItemTypeStatusIndex"],
        [89, "SessionEndInbox"],
        [90, "PipelineRuns"],
        [91, "PipelineBudget"],
        [92, "PipelineSessionUsage"],
        [93, "PipelineInconclusiveReason"],
        [94, "PipelineRunMetrics"],
        [95, "PipelineNotify"],
        [96, "PipelineCandidatesExhausted"],
        [97, "PipelineDailyBrief"],
        [98, "PipelineRunClaimToken"],
        [99, "PipelineRunController"],
        [100, "CommandReceiptResult"],
        [101, "AuthPeerEnvironmentBinding"],
        [102, "ChildSessionSummary"],
        [103, "ProjectionThreadMessagePreview"],
        [104, "CommandAssistState"],
        [105, "ChildSessionSummaryRemote"],
        [106, "ScheduledTaskPendingDeletes"],
        [107, "ThreadTrash"],
        [108, "Bots"],
        [109, "RetireOrphanBots"],
        [110, "ScheduledTaskBotId"],
        [111, "ChildSessionSummaryAgent"],
        [112, "ProviderTurnUsage"],
        [113, "PurgeThreadRecords"],
        [114, "ChildSessionSummaryPullRequest"],
        [115, "BotHeldActions"],
        [116, "QueuedTurnInputIndexJsonValid"],
        [117, "TurnItemMessageOrdinalIndex"],
        [118, "ThreadCreatorIndex"],
        [119, "NodeCheckpointScopeIndex"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 55`,
        [{ created_at: "2026-09-15 00:00:00" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("upgrades an existing command receipt table with batch results", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 99 });
      const before = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(orchestration_command_receipts)`;
      assert.isFalse(before.some((column) => column.name === "result"));
      assert.deepStrictEqual(yield* runMigrations(), [
        [100, "CommandReceiptResult"],
        [101, "AuthPeerEnvironmentBinding"],
        [102, "ChildSessionSummary"],
        [103, "ProjectionThreadMessagePreview"],
        [104, "CommandAssistState"],
        [105, "ChildSessionSummaryRemote"],
        [106, "ScheduledTaskPendingDeletes"],
        [107, "ThreadTrash"],
        [108, "Bots"],
        [109, "RetireOrphanBots"],
        [110, "ScheduledTaskBotId"],
        [111, "ChildSessionSummaryAgent"],
        [112, "ProviderTurnUsage"],
        [113, "PurgeThreadRecords"],
        [114, "ChildSessionSummaryPullRequest"],
        [115, "BotHeldActions"],
        [116, "QueuedTurnInputIndexJsonValid"],
        [117, "TurnItemMessageOrdinalIndex"],
        [118, "ThreadCreatorIndex"],
        [119, "NodeCheckpointScopeIndex"],
      ]);
      const after = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(orchestration_command_receipts)`;
      assert.isTrue(after.some((column) => column.name === "result"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades preview migration 54 with index cleanup %s",
    (withIndexes) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 52 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "53_PullRequestFilesViewed": PullRequestFilesViewed,
            "54_OrchestrationV2": OrchestrationV2,
            ...(withIndexes
              ? { "55_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes }
              : {}),
          }),
        });
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          history.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_threads)`;
        assert.ok(columns.some((column) => column.name === "auto_settle_disabled_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back schema and ledger together on failure and can retry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        CREATE TRIGGER fail_preview_upgrade BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.name = 'PullRequestFilesViewed'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53`,
        [{ migration_id: 53, name: "OrchestrationV2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`,
        [],
      );
      assert.strictEqual((yield* sql`SELECT * FROM orchestration_v2_legacy_imports`).length, 1);
      yield* sql`DROP TRIGGER fail_preview_upgrade`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "ProjectionMessageSearchText"],
        [82, "TurnItemConversationIndex"],
        [83, "CommandReadIndexes"],
        [84, "LastExecutedRunIndex"],
        [85, "TurnItemCounts"],
        [86, "QueuedTurnInputIndex"],
        [87, "ProjectionProjectsCustomTitle"],
        [88, "TurnItemTypeStatusIndex"],
        [89, "SessionEndInbox"],
        [90, "PipelineRuns"],
        [91, "PipelineBudget"],
        [92, "PipelineSessionUsage"],
        [93, "PipelineInconclusiveReason"],
        [94, "PipelineRunMetrics"],
        [95, "PipelineNotify"],
        [96, "PipelineCandidatesExhausted"],
        [97, "PipelineDailyBrief"],
        [98, "PipelineRunClaimToken"],
        [99, "PipelineRunController"],
        [100, "CommandReceiptResult"],
        [101, "AuthPeerEnvironmentBinding"],
        [102, "ChildSessionSummary"],
        [103, "ProjectionThreadMessagePreview"],
        [104, "CommandAssistState"],
        [105, "ChildSessionSummaryRemote"],
        [106, "ScheduledTaskPendingDeletes"],
        [107, "ThreadTrash"],
        [108, "Bots"],
        [109, "RetireOrphanBots"],
        [110, "ScheduledTaskBotId"],
        [111, "ChildSessionSummaryAgent"],
        [112, "ProviderTurnUsage"],
        [113, "PurgeThreadRecords"],
        [114, "ChildSessionSummaryPullRequest"],
        [115, "BotHeldActions"],
        [116, "QueuedTurnInputIndexJsonValid"],
        [117, "TurnItemMessageOrdinalIndex"],
        [118, "ThreadCreatorIndex"],
        [119, "NodeCheckpointScopeIndex"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unexpected later migrations without modifying their history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'UnknownFork')`;
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        history,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
