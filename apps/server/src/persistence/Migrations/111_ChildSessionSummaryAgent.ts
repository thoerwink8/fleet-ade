import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

/** Provider and model display names for a child summary row. Null on rows written before this. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE child_session_summary ADD COLUMN agent_provider TEXT`;
  yield* sql`ALTER TABLE child_session_summary ADD COLUMN agent_model TEXT`;
});
