import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { FleetTaskControlInput, FleetTaskControlResult } from "./fleetTaskControl.ts";

const claim = {
  attempt: 2,
  taskStatus: "cancelled",
  state: "released",
  holderEnvironment: "machine-a",
  leaseUntil: "2026-01-01T00:00:00.000Z",
} as const;

it("control results survive the real encode and decode unchanged", () => {
  const wire = Schema.fromJsonString(FleetTaskControlResult);
  const roundTrip = (result: FleetTaskControlResult) =>
    Schema.decodeSync(wire)(Schema.encodeSync(wire)(result));
  const results: ReadonlyArray<FleetTaskControlResult> = [
    { outcome: "done", claim },
    { outcome: "already", claim: { attempt: 0, taskStatus: "working", leaseUntil: "x" } },
    ...(
      [
        "still-running",
        "completed",
        "parent-ended",
        "not-coordinator",
        "no-machine",
        "not-subtask",
      ] as const
    ).flatMap((reason) => [
      { outcome: "refused", reason } as const,
      { outcome: "refused", reason, claim } as const,
    ]),
  ];
  for (const result of results) expect(roundTrip(result)).toEqual(result);
});

it("control input refuses a negative attempt and a non-positive issue", () => {
  const decode = Schema.decodeUnknownSync(FleetTaskControlInput);
  const base = { repo: "example/one", issue: 7, taskId: "child", expectedAttempt: 0 };
  expect(decode(base)).toEqual(base);
  expect(() => decode({ ...base, expectedAttempt: -1 })).toThrow();
  expect(() => decode({ ...base, issue: 0 })).toThrow();
});
