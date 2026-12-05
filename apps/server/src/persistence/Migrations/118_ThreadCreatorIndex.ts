import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A shell counts the sessions an agent created from a thread by `$.creatorThreadId`; without this
 * index each shell read scans every thread's payload. The expression and the WHERE must stay
 * identical to that query's, or SQLite will not use the index. `json_valid` keeps a payload that
 * is not JSON out of it: json_extract would fail its write.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_creator_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.creatorThreadId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.creatorThreadId') IS NOT NULL
  `;
});
