import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0113 from "./113_PurgeThreadRecords.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("113_PurgeThreadRecords", (it) => {
  it.effect("cleans historical tombstones without touching live or recoverable threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 112 });
      yield* Migration0113;
      const createdAt = "2026-11-01T00:00:00.000Z";
      const deletedAt = "2026-11-02T00:00:00.000Z";
      yield* sql`
        CREATE TABLE checkpoint_diff_blobs (
          thread_id TEXT NOT NULL,
          from_turn_count INTEGER NOT NULL,
          to_turn_count INTEGER NOT NULL,
          diff TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (thread_id, from_turn_count, to_turn_count)
        )
      `;

      for (const [threadId, threadDeletedAt] of [
        ["thread-live", null],
        ["thread-trash", deletedAt],
        ["thread-purged", deletedAt],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, active_provider_thread_id,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${threadId}, 'project-1', ${threadId}, 'codex', 'codex',
            'full-access', 'default', NULL, ${createdAt}, ${createdAt}, NULL,
            ${threadDeletedAt}, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${`message:${threadId}`}, ${threadId}, 'user', 0, ${createdAt}, ${createdAt}, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_usage (
            thread_id, provider_turn_id, driver, turn_ordinal, invocation_index,
            granularity, ended_at
          ) VALUES (
            ${threadId}, ${`turn:${threadId}`}, 'codex', 1, 0, 'turn', ${createdAt}
          )
        `;
        yield* sql`
          INSERT INTO command_assist_state (thread_id, state_json, updated_at)
          VALUES (${threadId}, '{}', ${createdAt})
        `;
        yield* sql`
          INSERT INTO checkpoint_diff_blobs (
            thread_id, from_turn_count, to_turn_count, diff, created_at
          ) VALUES (${threadId}, 0, 1, 'private diff', ${createdAt})
        `;
      }
      yield* sql`
        INSERT INTO orchestration_v2_projection_thread_trash (
          thread_id, project_id, deleted_at, purge_due_at, cascade_root_id
        ) VALUES ('thread-trash', 'project-1', ${deletedAt}, 1, 'thread-trash')
      `;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 113 }), [
        [113, "PurgeThreadRecords"],
      ]);

      const readCounts = () =>
        sql<{ readonly thread_id: string; readonly records: number }>`
          SELECT thread.thread_id,
            (SELECT COUNT(*) FROM orchestration_v2_projection_messages AS message
             WHERE message.thread_id = thread.thread_id) +
            (SELECT COUNT(*) FROM orchestration_v2_projection_turn_usage AS usage
             WHERE usage.thread_id = thread.thread_id) +
            (SELECT COUNT(*) FROM command_assist_state AS assist
             WHERE assist.thread_id = thread.thread_id) +
            (SELECT COUNT(*) FROM checkpoint_diff_blobs AS diff
             WHERE diff.thread_id = thread.thread_id) AS records
          FROM orchestration_v2_projection_threads AS thread
          ORDER BY thread.thread_id
        `;
      assert.deepEqual(yield* readCounts(), [
        { thread_id: "thread-live", records: 4 },
        { thread_id: "thread-purged", records: 0 },
        { thread_id: "thread-trash", records: 4 },
      ]);

      yield* Migration0113;
      assert.deepEqual(yield* readCounts(), [
        { thread_id: "thread-live", records: 4 },
        { thread_id: "thread-purged", records: 0 },
        { thread_id: "thread-trash", records: 4 },
      ]);
    }),
  );
});
