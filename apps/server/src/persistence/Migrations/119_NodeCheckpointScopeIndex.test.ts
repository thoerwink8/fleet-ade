import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const insertNode = (id: string, scopeId: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_nodes (
        node_id, thread_id, root_node_id, kind, status, checkpoint_scope_id, payload_json
      ) VALUES (${id}, 'thread-1', ${id}, 'tool', 'completed', ${scopeId}, '{}')
    `;
  });

// The purge's sharing check; the plan below pins that it searches by the index.
const sharing = `
  SELECT node.node_id AS id
  FROM json_each('["scope-a"]') AS requested
  JOIN orchestration_v2_projection_nodes AS node ON node.checkpoint_scope_id = requested.value
  ORDER BY node.node_id
`;

it.effect("upgrades a database with nodes and searches them by checkpoint scope", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 118 });
    yield* insertNode("old-a", "scope-a");
    yield* insertNode("old-none", null);

    assert.deepEqual(
      (yield* runMigrations()).map(([id]) => id),
      [119],
    );
    yield* insertNode("new-a", "scope-a");
    yield* insertNode("new-b", "scope-b");

    assert.deepEqual(yield* sql.unsafe(sharing), [{ id: "new-a" }, { id: "old-a" }]);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${sharing}`);
    assert.isTrue(
      plan.some((row) =>
        row.detail.includes("orchestration_v2_projection_nodes_checkpoint_scope_idx"),
      ),
    );
    assert.isFalse(plan.some((row) => row.detail.startsWith("SCAN node")));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
