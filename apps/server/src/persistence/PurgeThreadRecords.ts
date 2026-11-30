import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const purgeThreadRecords = Effect.fn("PurgeThreadRecords.purgeThreadRecords")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  yield* sql`
    DELETE FROM orchestration_v2_projection_context_transfers
    WHERE source_thread_id = ${threadId} OR target_thread_id = ${threadId}
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${threadId}`;
  yield* sql`
    DELETE FROM orchestration_v2_projection_checkpoint_scopes WHERE thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
  yield* sql`
    DELETE FROM orchestration_v2_projection_turn_item_counts WHERE thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM orchestration_v2_projection_plans WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`;
  yield* sql`
    DELETE FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM orchestration_v2_projection_turn_usage WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
  yield* sql`
    DELETE FROM orchestration_v2_projection_provider_threads
    WHERE thread_id = ${threadId}
      OR owner_node_id IN (
        SELECT node_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId}
      )
      OR provider_thread_id IN (
        SELECT provider_thread_id FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
      )
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_provider_sessions
    WHERE provider_session_id IN (
      SELECT binding.provider_session_id
      FROM orchestration_v2_projection_provider_session_bindings AS binding
      WHERE binding.thread_id = ${threadId}
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_provider_session_bindings AS other
          WHERE other.provider_session_id = binding.provider_session_id
            AND other.thread_id != ${threadId}
        )
    )
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_provider_session_bindings
    WHERE thread_id = ${threadId}
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_provider_sessions
    WHERE thread_id = ${threadId}
      AND NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_provider_session_bindings AS binding
        WHERE binding.provider_session_id = orchestration_v2_projection_provider_sessions.provider_session_id
      )
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_provider_sessions AS session
    SET thread_id = (
      SELECT MIN(binding.thread_id)
      FROM orchestration_v2_projection_provider_session_bindings AS binding
      WHERE binding.provider_session_id = session.provider_session_id
    )
    WHERE session.thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`;
  yield* sql`
    DELETE FROM child_session_summary
    WHERE thread_id = ${threadId} OR parent_thread_id = ${threadId}
  `;
  yield* sql`DELETE FROM command_assist_state WHERE thread_id = ${threadId}`;
  yield* sql`DELETE FROM mcp_app_model_context WHERE thread_id = ${threadId}`;
  const legacyCheckpointTables = yield* sql<{ readonly present: number }>`
    SELECT EXISTS (
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'checkpoint_diff_blobs'
    ) AS present
  `;
  if (legacyCheckpointTables[0]?.present === 1) {
    yield* sql`DELETE FROM checkpoint_diff_blobs WHERE thread_id = ${threadId}`;
  }
  yield* sql`
    DELETE FROM orchestration_v2_projection_thread_trash WHERE thread_id = ${threadId}
  `;
});
