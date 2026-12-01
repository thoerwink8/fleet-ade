import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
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

it.effect(
  "an attempt bump keeps the opened thread in previousThreadId; a repeat does not roll over",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* FleetTaskPickups.migrate;
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      yield* FleetTaskPickups.markOpened(sql, {
        repo: "example/one",
        issue: 7,
        taskId: "subtask-a",
        attempt: 2,
        threadId: "fleet:example/one:7:subtask-a:a2",
      });
      const opened = yield* FleetTaskPickups.list(sql);
      expect(opened[0]).toMatchObject({
        phase: "opened",
        threadId: "fleet:example/one:7:subtask-a:a2",
        previousThreadId: null,
      });

      // A duplicate receipt of the same attempt keeps the opened phase and thread.
      yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
      const repeated = yield* FleetTaskPickups.list(sql);
      expect(repeated[0]).toMatchObject({
        phase: "opened",
        threadId: "fleet:example/one:7:subtask-a:a2",
        previousThreadId: null,
      });

      // The newer attempt re-arms the row and remembers which thread it replaces.
      yield* FleetTaskPickups.record(sql, assignment.coordinator, {
        repo: "example/one",
        issue: 7,
        taskId: "subtask-a",
        attempt: 3,
        fencing: "3",
        leaseUntil: "2999-01-01T00:00:00.000Z",
      });
      const bumped = yield* FleetTaskPickups.list(sql);
      expect(bumped[0]).toMatchObject({
        phase: "accepted",
        threadId: null,
        previousThreadId: "fleet:example/one:7:subtask-a:a2",
        tries: 0,
        reason: null,
      });
      // The opened row's mark for the old attempt must not land on the new one.
      yield* FleetTaskPickups.markOpened(sql, {
        repo: "example/one",
        issue: 7,
        taskId: "subtask-a",
        attempt: 2,
        threadId: "fleet:example/one:7:subtask-a:a2",
      });
      const afterStaleMark = yield* FleetTaskPickups.list(sql);
      expect(afterStaleMark[0]).toMatchObject({ phase: "accepted", threadId: null });
    }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })))),
);

it.effect("recordRetry counts tries with its reason and updates the row timestamp", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* FleetTaskPickups.migrate;
    yield* FleetTaskPickups.record(sql, assignment.coordinator, assignment.value);
    const before = yield* FleetTaskPickups.list(sql);
    expect(before[0]).toMatchObject({ tries: 0, reason: null });

    yield* TestClock.adjust("1 minute");
    yield* FleetTaskPickups.recordRetry(sql, {
      repo: "example/one",
      issue: 7,
      taskId: "subtask-a",
      attempt: 2,
      reason: "unreadable",
    });
    const once = yield* FleetTaskPickups.list(sql);
    expect(once[0]).toMatchObject({ tries: 1, reason: "unreadable", phase: "accepted" });
    expect(once[0]?.updatedAt).not.toBe(before[0]?.updatedAt);

    yield* FleetTaskPickups.recordRetry(sql, {
      repo: "example/one",
      issue: 7,
      taskId: "subtask-a",
      attempt: 2,
      reason: "diverged",
    });
    const twice = yield* FleetTaskPickups.list(sql);
    expect(twice[0]).toMatchObject({ tries: 2, reason: "diverged" });

    // A retry written against an attempt the row already passed is a no-op.
    yield* FleetTaskPickups.record(sql, assignment.coordinator, {
      repo: "example/one",
      issue: 7,
      taskId: "subtask-a",
      attempt: 3,
      fencing: "3",
      leaseUntil: "2999-01-01T00:00:00.000Z",
    });
    yield* FleetTaskPickups.recordRetry(sql, {
      repo: "example/one",
      issue: 7,
      taskId: "subtask-a",
      attempt: 2,
      reason: "stale",
    });
    const stale = yield* FleetTaskPickups.list(sql);
    expect(stale[0]).toMatchObject({ attempt: 3, tries: 0, reason: null });
  }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })))),
);

it.effect("a database migrated forward from the old column set reads its rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE fleet_task_pickups (
        coordinator TEXT NOT NULL,
        repo TEXT NOT NULL,
        issue INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        parent_task_id TEXT,
        attempt INTEGER NOT NULL,
        fencing TEXT NOT NULL,
        lease_until TEXT NOT NULL,
        spec_json TEXT,
        received_at TEXT NOT NULL,
        PRIMARY KEY (repo, issue, task_id)
      )
    `;
    yield* sql`
      INSERT INTO fleet_task_pickups (
        coordinator, repo, issue, task_id, parent_task_id, attempt, fencing, lease_until,
        spec_json, received_at
      ) VALUES (
        'coordinator', 'example/one', 7, 'subtask-a', 'root', 2, '2',
        '2999-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z'
      )
    `;
    yield* FleetTaskPickups.migrate;
    const rows = yield* FleetTaskPickups.list(sql);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId: "subtask-a",
      attempt: 2,
      phase: "accepted",
      threadId: null,
      previousThreadId: null,
      tries: 0,
      reason: null,
    });
    expect(rows[0]?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
  }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" })))),
);
