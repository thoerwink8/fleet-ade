import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  FleetTaskCreateInput,
  FleetTaskCreateResult,
  FleetTaskRedispatchInput,
  FleetTaskStopInput,
} from "./fleetTasks.ts";

const assigned = { dispatch: "assigned", environmentId: "machine-a", attempt: 1 } as const;

it("create results survive the real encode and decode unchanged", () => {
  const wire = Schema.fromJsonString(FleetTaskCreateResult);
  const results: ReadonlyArray<FleetTaskCreateResult> = [
    { outcome: "created", ...assigned },
    { outcome: "existing", ...assigned },
    { outcome: "created", dispatch: "no-machine" },
    { outcome: "existing", dispatch: "no-machine" },
    ...(
      [
        "invalid-task-id",
        "invalid-spec",
        "not-coordinator",
        "parent-not-found",
        "parent-ended",
        "task-exists",
        "spec-mismatch",
      ] as const
    ).map((reason) => ({ outcome: "refused", reason }) as const),
  ];
  for (const result of results) {
    expect(Schema.decodeSync(wire)(Schema.encodeSync(wire)(result))).toEqual(result);
  }
});

it("create input refuses a non-positive issue and a blank task id", () => {
  const decode = Schema.decodeUnknownSync(FleetTaskCreateInput);
  const base = {
    repo: "example/one",
    issue: 7,
    taskId: "child",
    parentTaskId: "root",
    title: "Child",
    message: "do the thing",
  };
  expect(decode(base)).toEqual(base);
  expect(() => decode({ ...base, issue: 0 })).toThrow();
  expect(() => decode({ ...base, taskId: " " })).toThrow();
});

it.each([
  ["stop", FleetTaskStopInput],
  ["redispatch", FleetTaskRedispatchInput],
] as const)("%s input refuses a negative attempt and a non-positive issue", (_name, schema) => {
  const decode = Schema.decodeUnknownSync(schema);
  const base = { repo: "example/one", issue: 7, taskId: "child", expectedAttempt: 0 };
  expect(decode(base)).toEqual(base);
  expect(() => decode({ ...base, expectedAttempt: -1 })).toThrow();
  expect(() => decode({ ...base, issue: 0 })).toThrow();
  expect(() => decode({ ...base, issue: -3 })).toThrow();
});
