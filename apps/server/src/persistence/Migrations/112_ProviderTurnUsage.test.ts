import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

const insertProviderTurn = (
  sql: SqlClient.SqlClient,
  input: {
    readonly providerTurnId: string;
    readonly ordinal: number;
    readonly payload: Record<string, unknown>;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_provider_turns (
    provider_turn_id,
    thread_id,
    provider_thread_id,
    node_id,
    run_attempt_id,
    ordinal,
    status,
    started_at,
    completed_at,
    payload_json
  )
  VALUES (
    ${input.providerTurnId},
    'thread-1',
    'provider-thread-1',
    'node-1',
    NULL,
    ${input.ordinal},
    'completed',
    '2026-03-01T00:00:00.000Z',
    '2026-03-01T00:00:05.000Z',
    ${JSON.stringify(input.payload)}
  )
`;

const completedTurnPayload = {
  startedAt: "2026-03-01T00:00:00.000Z",
  completedAt: "2026-03-01T00:00:05.000Z",
  nativeTurnRef: { driver: "claudeAgent", nativeId: "native-1", strength: "strong" },
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: 10_000,
    outputTokens: 500,
    cachedInputTokens: 6_000,
    cacheCreationTokens: 2_000,
    reasoningTokens: 300,
    models: ["claude-sonnet-4-6"],
  },
};

layer("112_ProviderTurnUsage", (it) => {
  it.effect("backfills completed turns with usage and skips turns without it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 111 });
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-with-usage",
        ordinal: 1,
        payload: completedTurnPayload,
      });
      // Missing cacheCreationTokens keeps that field null and does not offset input.
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-partial-usage",
        ordinal: 2,
        payload: {
          ...completedTurnPayload,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 100,
            outputTokens: 30,
            cachedInputTokens: 40,
          },
        },
      });
      // Unavailable usage, a running turn, and a provider turn without native reference
      // all stay empty: there is nothing honest to copy.
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-no-usage",
        ordinal: 3,
        payload: {
          ...completedTurnPayload,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
        },
      });
      // A turn still running has no completion to anchor the row on.
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-still-running",
        ordinal: 4,
        payload: { ...completedTurnPayload, completedAt: null },
      });
      // A provider turn never tied to a native turn cannot be driven back to a driver.
      yield* insertProviderTurn(sql, {
        providerTurnId: "turn-without-native-ref",
        ordinal: 5,
        payload: { ...completedTurnPayload, nativeTurnRef: null },
      });

      yield* runMigrations({ toMigrationInclusive: 112 });

      const rows = yield* sql<{
        readonly provider_turn_id: string;
        readonly driver: string;
        readonly turn_ordinal: number;
        readonly invocation_index: number;
        readonly granularity: string;
        readonly model: string | null;
        readonly uncached_input_tokens: number | null;
        readonly cached_input_tokens: number | null;
        readonly cache_creation_tokens: number | null;
        readonly output_tokens: number | null;
        readonly reasoning_tokens: number | null;
        readonly started_at: string | null;
        readonly ended_at: string;
        readonly duration_ms: number | null;
        readonly reported_cost_usd: number | null;
      }>`
        SELECT provider_turn_id, driver, turn_ordinal, invocation_index, granularity, model,
               uncached_input_tokens, cached_input_tokens, cache_creation_tokens, output_tokens,
               reasoning_tokens, started_at, ended_at, duration_ms, reported_cost_usd
        FROM orchestration_v2_projection_turn_usage
        ORDER BY provider_turn_id, invocation_index
      `;

      assert.deepEqual(rows, [
        {
          provider_turn_id: "turn-partial-usage",
          driver: "claudeAgent",
          turn_ordinal: 2,
          invocation_index: 0,
          granularity: "turn",
          model: null,
          uncached_input_tokens: 60,
          cached_input_tokens: 40,
          cache_creation_tokens: null,
          output_tokens: 30,
          reasoning_tokens: null,
          started_at: "2026-03-01T00:00:00.000Z",
          ended_at: "2026-03-01T00:00:05.000Z",
          duration_ms: null,
          reported_cost_usd: null,
        },
        {
          provider_turn_id: "turn-with-usage",
          driver: "claudeAgent",
          turn_ordinal: 1,
          invocation_index: 0,
          granularity: "turn",
          model: "claude-sonnet-4-6",
          uncached_input_tokens: 2_000,
          cached_input_tokens: 6_000,
          cache_creation_tokens: 2_000,
          output_tokens: 500,
          reasoning_tokens: 300,
          started_at: "2026-03-01T00:00:00.000Z",
          ended_at: "2026-03-01T00:00:05.000Z",
          duration_ms: null,
          reported_cost_usd: null,
        },
      ]);

      const indexRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_usage_thread_idx'
      `;
      assert.lengthOf(indexRows, 1);
    }),
  );
});
