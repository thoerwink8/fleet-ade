import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

/** The pull request's own page, title, and draft state on a child summary row. Null on rows written before this. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE child_session_summary ADD COLUMN pr_url TEXT`;
  yield* sql`ALTER TABLE child_session_summary ADD COLUMN pr_title TEXT`;
  yield* sql`ALTER TABLE child_session_summary ADD COLUMN pr_is_draft INTEGER`;
});
