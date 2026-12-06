import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Purging a thread asks which nodes of other threads still name its checkpoint scopes
 * (`checkpoint_scope_id = ?`); without this index each purge scans every node, and the recently
 * deleted cleanup purges in batches. The column is a plain one, so no JSON guard is needed. The
 * WHERE is implied by any equality on the column, so SQLite still uses the index for that query.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_checkpoint_scope_idx
    ON orchestration_v2_projection_nodes(checkpoint_scope_id)
    WHERE checkpoint_scope_id IS NOT NULL
  `;
});
