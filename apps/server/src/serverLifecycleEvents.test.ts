import { expect, it } from "@effect/vitest";
import type { ServerLifecycleStreamEvent } from "@t3tools/contracts";

import { lifecycleEventOffered } from "./serverLifecycleEvents.ts";

const waitEvent: ServerLifecycleStreamEvent = {
  version: 1,
  sequence: 3,
  type: "selfUpdateWait",
  payload: { targetVersion: "1.1.0", waitingRuns: 2 },
};
const migrationEvent: ServerLifecycleStreamEvent = {
  version: 1,
  sequence: 4,
  type: "legacyThreadMigration",
  payload: { status: "running", totalThreadCount: 1 },
};

it("offers the update wait only to clients that asked for it", () => {
  expect(lifecycleEventOffered(waitEvent, { selfUpdateWait: true })).toBe(true);
  expect(lifecycleEventOffered(waitEvent, {})).toBe(false);
  expect(lifecycleEventOffered(waitEvent, { selfUpdateWait: false })).toBe(false);
});

it("offers every other lifecycle event regardless of the flag", () => {
  expect(lifecycleEventOffered(migrationEvent, {})).toBe(true);
  expect(lifecycleEventOffered(migrationEvent, { selfUpdateWait: true })).toBe(true);
});
