import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { EnvironmentConnectionPhase } from "./presentation.ts";
import {
  DISCONNECT_GRACE_MS,
  INITIAL_ENVIRONMENT_REACHABILITY,
  isEnvironmentConnected,
  resolveEnvironmentReachability,
  type EnvironmentReachability,
} from "./reachability.ts";

const MAC = EnvironmentId.make("mac");
const LINUX = EnvironmentId.make("linux");

/** Replays `[atMs, phases]` steps through the resolver, as the atom does on each phase change or timer. */
function replay(
  steps: ReadonlyArray<readonly [number, Partial<Record<string, EnvironmentConnectionPhase>>]>,
) {
  let reachability: EnvironmentReachability = INITIAL_ENVIRONMENT_REACHABILITY;
  const seen: Array<{ at: number; disconnected: string[]; nextCheckAt: number | null }> = [];
  for (const [at, phases] of steps) {
    const resolved = resolveEnvironmentReachability({
      phases: new Map(
        Object.entries(phases).map(([id, phase]) => [EnvironmentId.make(id), phase!] as const),
      ),
      previous: reachability,
      now: at,
    });
    reachability = resolved.reachability;
    seen.push({
      at,
      disconnected: [...reachability.disconnected],
      nextCheckAt: resolved.nextCheckAt,
    });
  }
  return seen;
}

describe("isEnvironmentConnected", () => {
  it.each([
    ["connected", true],
    ["connecting", false],
    ["reconnecting", false],
    ["offline", false],
    ["available", false],
    ["error", false],
    ["unsupported", false],
    [null, false],
    [undefined, false],
  ] as const)("%s -> %s", (phase, expected) => {
    expect(isEnvironmentConnected(phase)).toBe(expected);
  });
});

describe("resolveEnvironmentReachability", () => {
  // The definition of "disconnected": one row per phase the user can see, at the start of the
  // window and once it has run out.
  it.each([
    ["connecting", false, true],
    ["reconnecting", false, true],
    ["offline", false, true],
    ["error", true, true],
    ["unsupported", true, true],
    ["available", true, true],
    ["connected", false, false],
  ] as const)(
    "%s: disconnected at once = %s, after the grace window = %s",
    (phase, immediately, afterGrace) => {
      const [first, last] = replay([
        [0, { [MAC]: phase }],
        [DISCONNECT_GRACE_MS, { [MAC]: phase }],
      ]);
      expect(first!.disconnected.includes(MAC)).toBe(immediately);
      expect(last!.disconnected.includes(MAC)).toBe(afterGrace);
    },
  );

  it("keeps an environment that reconnects inside the window out of the set the whole time", () => {
    const steps = replay([
      [0, { [MAC]: "connected" }],
      [1_000, { [MAC]: "reconnecting" }],
      [1_000 + DISCONNECT_GRACE_MS - 1, { [MAC]: "reconnecting" }],
      [1_000 + DISCONNECT_GRACE_MS - 1, { [MAC]: "connected" }],
      [1_000 + DISCONNECT_GRACE_MS + 10_000, { [MAC]: "connected" }],
    ]);
    expect(steps.map((step) => step.disconnected)).toEqual([[], [], [], [], []]);
  });

  it("enters at the end of the window, says when to look again, and leaves the moment it reconnects", () => {
    const steps = replay([
      [0, { [MAC]: "connected" }],
      [1_000, { [MAC]: "reconnecting" }],
      [1_000 + DISCONNECT_GRACE_MS, { [MAC]: "reconnecting" }],
      [20_000, { [MAC]: "connected" }],
    ]);
    expect(steps[1]).toMatchObject({ disconnected: [], nextCheckAt: 1_000 + DISCONNECT_GRACE_MS });
    expect(steps[2]).toMatchObject({ disconnected: [MAC], nextCheckAt: null });
    expect(steps[3]).toMatchObject({ disconnected: [], nextCheckAt: null });
  });

  it("measures the window from the first moment it was not connected, not from each retry", () => {
    const steps = replay([
      [0, { [MAC]: "connecting" }],
      [2_000, { [MAC]: "reconnecting" }],
      [DISCONNECT_GRACE_MS, { [MAC]: "connecting" }],
    ]);
    expect(steps.map((step) => step.disconnected)).toEqual([[], [], [MAC]]);
  });

  it("does not leave the set when a failed attempt turns into a retry", () => {
    const steps = replay([
      [0, { [MAC]: "error" }],
      [1_000, { [MAC]: "reconnecting" }],
      [2_000, { [MAC]: "offline" }],
    ]);
    expect(steps.map((step) => step.disconnected)).toEqual([[MAC], [MAC], [MAC]]);
  });

  it("starts a new window each time it drops again", () => {
    const steps = replay([
      [0, { [MAC]: "reconnecting" }],
      [DISCONNECT_GRACE_MS, { [MAC]: "reconnecting" }],
      [DISCONNECT_GRACE_MS + 1, { [MAC]: "connected" }],
      [DISCONNECT_GRACE_MS + 2, { [MAC]: "reconnecting" }],
      [DISCONNECT_GRACE_MS + 3, { [MAC]: "reconnecting" }],
    ]);
    expect(steps.map((step) => step.disconnected)).toEqual([[], [MAC], [], [], []]);
  });

  it("judges each environment on its own and reports the earliest deadline", () => {
    const steps = replay([
      [0, { [MAC]: "connecting", [LINUX]: "connected" }],
      [1_000, { [MAC]: "connecting", [LINUX]: "reconnecting" }],
      [DISCONNECT_GRACE_MS, { [MAC]: "connecting", [LINUX]: "reconnecting" }],
    ]);
    expect(steps[1]!.nextCheckAt).toBe(DISCONNECT_GRACE_MS);
    expect(steps[2]).toMatchObject({
      disconnected: [MAC],
      nextCheckAt: 1_000 + DISCONNECT_GRACE_MS,
    });
  });

  it("forgets an environment that leaves the catalog", () => {
    const steps = replay([
      [0, { [MAC]: "error" }],
      [1_000, {}],
    ]);
    expect(steps[1]!.disconnected).toEqual([]);
  });

  it("returns the same value when nothing changed, so readers can compare by identity", () => {
    const phases = new Map([[MAC, "error" as const]]);
    const first = resolveEnvironmentReachability({
      phases,
      previous: INITIAL_ENVIRONMENT_REACHABILITY,
      now: 0,
    });
    const second = resolveEnvironmentReachability({
      phases,
      previous: first.reachability,
      now: 1_000,
    });
    expect(second.reachability).toBe(first.reachability);
  });

  it("keeps the disconnected set itself when only a grace window opens or closes", () => {
    const first = resolveEnvironmentReachability({
      phases: new Map([
        [MAC, "error" as const],
        [LINUX, "connected" as const],
      ]),
      previous: INITIAL_ENVIRONMENT_REACHABILITY,
      now: 0,
    });
    const second = resolveEnvironmentReachability({
      phases: new Map([
        [MAC, "error" as const],
        [LINUX, "reconnecting" as const],
      ]),
      previous: first.reachability,
      now: 1_000,
    });
    expect(second.reachability).not.toBe(first.reachability);
    expect(second.reachability.disconnected).toBe(first.reachability.disconnected);
  });
});
