import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { purgeThreadRecords } from "../PurgeThreadRecords.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tombstones = yield* sql<{ readonly thread_id: string }>`
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.deleted_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_thread_trash AS trash
        WHERE trash.thread_id = thread.thread_id
      )
    ORDER BY thread.thread_id
  `;
  yield* Effect.forEach(
    tombstones,
    (row) => purgeThreadRecords(sql, ThreadId.make(row.thread_id)),
    { concurrency: 1, discard: true },
  );
});
