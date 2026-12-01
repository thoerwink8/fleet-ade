import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

/**
 * Actions a bot was stopped from doing, waiting for a maintainer. Owned by the bot and kept in a
 * table of their own, never as runtime requests: a pending one must not hold back rotation,
 * compaction or the busy check. A bot has at most one pending record per action fingerprint.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_bot_held_actions (
      held_action_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      category TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      consumed_at TEXT,
      expired_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS orchestration_v2_projection_bot_held_actions_pending_idx
    ON orchestration_v2_projection_bot_held_actions(bot_id, fingerprint)
    WHERE status = 'pending'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_bot_held_actions_bot_idx
    ON orchestration_v2_projection_bot_held_actions(bot_id, status, created_at)
  `;
});
