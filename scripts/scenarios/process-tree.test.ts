import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { reap, reapTrees, survivorRoots, trackTree, type Proc } from "./process-tree.ts";
import { retryLocked } from "./shell.ts";

const runner = "node scripts/dev-runner.ts dev:server --home-dir C:/x";
const proc = (pid: number, ppid: number, created = `t${pid}`, commandLine?: string): Proc => ({
  pid,
  ppid,
  created,
  ...(commandLine === undefined ? {} : { commandLine }),
});

// 10 is the dev runner start-app recorded, 20 the vp it started, 30 the server under vp.
const whole = [proc(10, 1, "t10", runner), proc(20, 10), proc(30, 20), proc(99, 1)];
// The runner exits when start-app's pipes close; vp and the server are left with no parent link.
const orphaned = [proc(20, 10), proc(30, 20), proc(99, 1)];

describe("trackTree", () => {
  it("remembers a recorded runner and everything below it, and nothing else", () => {
    const tracked = trackTree(new Map(), whole, [10]);
    expect([...tracked.keys()].toSorted()).toEqual([10, 20, 30]);
  });

  it("does not take a recorded pid that no longer runs a dev runner", () => {
    const reused = [proc(10, 1, "t10", "C:\\Windows\\notepad.exe"), proc(20, 10)];
    expect(trackTree(new Map(), reused, [10]).size).toBe(0);
  });

  it("adds what started after the last look", () => {
    const first = trackTree(new Map(), [proc(10, 1, "t10", runner)], [10]);
    expect([...trackTree(first, whole, [10]).keys()].toSorted()).toEqual([10, 20, 30]);
  });

  it("reads backslashes in the command line as slashes", () => {
    const tracked = trackTree(
      new Map(),
      [proc(10, 1, "t10", "node D:\\repo\\scripts\\dev-runner.ts dev:web")],
      [10],
    );
    expect([...tracked.keys()]).toEqual([10]);
  });
});

describe("survivorRoots", () => {
  it("names vp when the runner above it is already gone", () => {
    const tracked = trackTree(new Map(), whole, [10]);
    expect(survivorRoots(tracked, orphaned)).toEqual([20]);
  });

  it("names the runner alone while the tree is whole", () => {
    const tracked = trackTree(new Map(), whole, [10]);
    expect(survivorRoots(tracked, whole)).toEqual([10]);
  });

  it("leaves a process that reused a pid", () => {
    const tracked = trackTree(new Map(), whole, [10]);
    const later = [proc(20, 1, "another start"), proc(30, 20)];
    expect(survivorRoots(tracked, later)).toEqual([30]);
  });
});

describe("reap", () => {
  it("ends the trees that are left after the runner exited, and no other process", () => {
    const killed: Array<number> = [];
    const tracked = trackTree(new Map(), whole, [10]);
    reap(tracked, { snapshot: () => orphaned, kill: (pid) => void killed.push(pid) });
    expect(killed).toEqual([20]);
  });

  it("ends a tree started now while it is whole", () => {
    const killed: Array<number> = [];
    reapTrees([10], { snapshot: () => whole, kill: (pid) => void killed.push(pid) });
    expect(killed).toEqual([10]);
  });
});

describe("retryLocked", () => {
  const locked = (failures: number) => {
    let calls = 0;
    const remove = Effect.suspend(() => {
      calls += 1;
      return calls <= failures ? Effect.fail("EBUSY: resource busy or locked") : Effect.void;
    });
    return { remove, calls: () => calls };
  };

  it.live("runs the delete again until the lock clears", () =>
    Effect.gen(function* () {
      const target = locked(3);
      yield* retryLocked(target.remove, { delay: "1 millis" });
      expect(target.calls()).toBe(4);
    }),
  );

  it.live("runs a delete that works once", () =>
    Effect.gen(function* () {
      const target = locked(0);
      yield* retryLocked(target.remove, { delay: "1 millis" });
      expect(target.calls()).toBe(1);
    }),
  );

  it.live("gives up with the last error after the retries", () =>
    Effect.gen(function* () {
      const target = locked(100);
      const error = yield* Effect.flip(
        retryLocked(target.remove, { retries: 4, delay: "1 millis" }),
      );
      expect(error).toBe("EBUSY: resource busy or locked");
      expect(target.calls()).toBe(5);
    }),
  );
});
