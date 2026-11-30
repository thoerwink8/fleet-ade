import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as FleetTaskPickups from "./FleetTaskPickups.ts";

const assignment = {
  coordinator: "coordinator",
  value: {
    repo: "example/one",
    issue: 7,
    taskId: "subtask-a",
    parentTaskId: "root",
    attempt: 2,
    fencing: "2",
    leaseUntil: "2999-01-01T00:00:00.000Z",
    spec: {
      title: "Fix the parser",
      message: "Make the parser accept UTF-16",
    },
  },
} as const;

it.effect(
  "a recorded pickup reads back with its spec, and a newer attempt overwrites the row",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const first = yield* FleetTaskPickups.list(sql);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        coordinator: "coordinator",
        repo: "example/one",
        issue: 7,
        taskId: "subtask-a",
        parentTaskId: "root",
        attempt: 2,
        fencing: "2",
        leaseUntil: "2999-01-01T00:00:00.000Z",
        spec: { title: "Fix the parser", message: "Make the parser accept UTF-16" },
      });

      // A repeated receipt of the same attempt is the same row, and a newer attempt replaces it.
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.record(sql, assignment.coordinator, {
        repo: "example/one",
        issue: 7,
        taskId: "subtask-a",
        attempt: 3,
        fencing: "3",
        leaseUntil: "2999-01-01T00:00:00.000Z",
      });
      const second = yield* FleetTaskPickups.list(sql);
      expect(second).toHaveLength(1);
      expect(second[0]).toMatchObject({
        attempt: 3,
        fencing: "3",
        parentTaskId: null,
        spec: null,
      });

      // A late receipt of an older attempt must not displace the newer record.
      yield* FleetTaskPickups.record(sql, "stale-coordinator", {
        ...assignment.value,
        attempt: 1,
        fencing: "1",
      });
      const afterStale = yield* FleetTaskPickups.list(sql);
      expect(afterStale).toHaveLength(1);
      expect(afterStale[0]).toMatchObject({
        coordinator: "coordinator",
        attempt: 3,
        fencing: "3",
        parentTaskId: null,
        spec: null,
      });
    }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })))),
);

it.effect("a pickup whose stored spec does not parse reads back without it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* FleetTaskPickups.migrate;
    yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
    yield* sql`UPDATE fleet_task_pickups SET spec_json = '{"title":1'`.pipe(Effect.orDie);
    const rows = yield* FleetTaskPickups.list(sql);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.spec).toBeNull();
    expect(rows[0]?.taskId).toBe("subtask-a");
  }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })))),
);
