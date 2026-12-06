import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const insertThread = (id: string, payloadJson: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', ${payloadJson}
      )
    `;
  });

// The query the shell count reads the creator index with; the plan below pins its shape.
const createdBy = `
  SELECT child.thread_id AS id
  FROM orchestration_v2_projection_threads child
  WHERE json_valid(child.payload_json)
    AND json_extract(child.payload_json, '$.creatorThreadId')
      IN (SELECT value FROM json_each('["parent"]'))
  ORDER BY child.thread_id
`;

it.effect("upgrades a database that already has created sessions, and keeps the index usable", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 117 });
    yield* insertThread("old-child", '{"creatorThreadId":"parent"}');
    yield* insertThread("old-plain", "{}");
    yield* insertThread("old-bad", "{not json");

    assert.deepEqual(
      (yield* runMigrations({ toMigrationInclusive: 118 })).map(([id]) => id),
      [118],
    );
    // A payload that is not JSON fails no write, before or after the index.
    yield* insertThread("new-child", '{"creatorThreadId":"parent"}');
    yield* insertThread("new-bad", "{still not json");
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
      WHERE thread_id = 'new-child'
    `;
    yield* insertThread("new-child-2", '{"creatorThreadId":"parent"}');

    assert.deepEqual(yield* sql.unsafe(createdBy), [{ id: "new-child-2" }, { id: "old-child" }]);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${createdBy}`);
    assert.isTrue(
      plan.some((row) => row.detail.includes("orchestration_v2_projection_threads_creator_idx")),
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
