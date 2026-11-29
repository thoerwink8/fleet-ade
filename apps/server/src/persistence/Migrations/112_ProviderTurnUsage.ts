import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Turns completed before this build carry usage only inside the provider turn payload. The
// backfill copies those per-turn totals as turn-granularity rows; per-invocation rows exist only
// for turns recorded after this build. `uncachedInputTokens` subtracts cached reads and writes
// from the payload's input total, which includes both.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_usage (
      thread_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      turn_ordinal INTEGER NOT NULL,
      invocation_index INTEGER NOT NULL,
      granularity TEXT NOT NULL CHECK (granularity IN ('invocation', 'turn')),
      native_invocation_id TEXT,
      model TEXT,
      uncached_input_tokens INTEGER,
      cached_input_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      started_at TEXT,
      ended_at TEXT NOT NULL,
      duration_ms INTEGER,
      reported_cost_usd REAL,
      PRIMARY KEY (provider_turn_id, invocation_index)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_usage_thread_idx
    ON orchestration_v2_projection_turn_usage (thread_id, turn_ordinal, invocation_index)
  `;

  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_usage (
      thread_id,
      provider_turn_id,
      driver,
      turn_ordinal,
      invocation_index,
      granularity,
      native_invocation_id,
      model,
      uncached_input_tokens,
      cached_input_tokens,
      cache_creation_tokens,
      output_tokens,
      reasoning_tokens,
      started_at,
      ended_at,
      duration_ms,
      reported_cost_usd
    )
    SELECT
      thread_id,
      provider_turn_id,
      json_extract(payload_json, '$.nativeTurnRef.driver'),
      ordinal,
      0,
      'turn',
      NULL,
      json_extract(payload_json, '$.turnTokenUsage.models[0]'),
      CASE
        WHEN json_type(payload_json, '$.turnTokenUsage.inputTokens') IN ('integer', 'real')
        THEN max(
          0,
          CAST(json_extract(payload_json, '$.turnTokenUsage.inputTokens') AS INTEGER)
            - CAST(COALESCE(json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens'), 0) AS INTEGER)
            - CAST(COALESCE(json_extract(payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0) AS INTEGER)
        )
      END,
      json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens'),
      json_extract(payload_json, '$.turnTokenUsage.cacheCreationTokens'),
      json_extract(payload_json, '$.turnTokenUsage.outputTokens'),
      json_extract(payload_json, '$.turnTokenUsage.reasoningTokens'),
      json_extract(payload_json, '$.startedAt'),
      json_extract(payload_json, '$.completedAt'),
      NULL,
      NULL
    FROM orchestration_v2_projection_provider_turns
    WHERE json_extract(payload_json, '$.turnTokenUsage.usageStatus') IN ('complete', 'partial')
      AND json_extract(payload_json, '$.completedAt') IS NOT NULL
      AND json_extract(payload_json, '$.nativeTurnRef.driver') IS NOT NULL
      AND (
        json_extract(payload_json, '$.turnTokenUsage.inputTokens') IS NOT NULL
        OR json_extract(payload_json, '$.turnTokenUsage.outputTokens') IS NOT NULL
        OR json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens') IS NOT NULL
        OR json_extract(payload_json, '$.turnTokenUsage.cacheCreationTokens') IS NOT NULL
        OR json_extract(payload_json, '$.turnTokenUsage.reasoningTokens') IS NOT NULL
      )
  `;
});
