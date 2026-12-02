import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { checkDelegatedParent } from "./delegatedParent.ts";

type Read = Parameters<typeof checkDelegatedParent>[0]["read"];
type Answer = Awaited<ReturnType<Read>>;

const parentThreadId = ThreadId.make("parent-thread");
const environmentId = EnvironmentId.make("parent-environment");
const stay = () => false;

describe("checkDelegatedParent", () => {
  it("opens a parent its environment still has", async () => {
    const opening = await checkDelegatedParent({
      environmentId,
      parentThreadId,
      read: async () => AsyncResult.success({ [parentThreadId]: "Parent" }),
      leftSince: stay,
    });
    expect(opening).toBe("open");
  });

  it("reports a parent deleted there, which is absent from the titles", async () => {
    const opening = await checkDelegatedParent({
      environmentId,
      parentThreadId,
      read: async () => AsyncResult.success({}),
      leftSince: stay,
    });
    expect(opening).toBe("deleted");
  });

  it("reports a parent it could not read", async () => {
    const opening = await checkDelegatedParent({
      environmentId,
      parentThreadId,
      read: async () =>
        AsyncResult.failure(Cause.fail(new Error("Failed to load orchestration V2 thread"))),
      leftSince: stay,
    });
    expect(opening).toBe("unreadable");
  });

  it("leaves the user where they went when the read answers late, whatever it says", async () => {
    let gone = false;
    const answers: ReadonlyArray<Answer> = [
      AsyncResult.success({ [parentThreadId]: "Parent" }),
      AsyncResult.success({}),
      AsyncResult.failure(Cause.fail(new Error("Failed to load orchestration V2 thread"))),
    ];
    for (const answer of answers) {
      gone = false;
      const opening = await checkDelegatedParent({
        environmentId,
        parentThreadId,
        read: async () => {
          gone = true;
          return answer;
        },
        leftSince: () => gone,
      });
      expect(opening).toBe("stale");
    }
  });

  it("reports a read that throws like one that fails", async () => {
    const opening = await checkDelegatedParent({
      environmentId,
      parentThreadId,
      read: async () => {
        throw new Error("socket closed");
      },
      leftSince: stay,
    });
    expect(opening).toBe("unreadable");
  });

  it("lets a second check of the same parent wait for the first, then reads again", async () => {
    let answer!: (result: Answer) => void;
    const held = new Promise<Answer>((resolve) => {
      answer = resolve;
    });
    const check = (read: Read) =>
      checkDelegatedParent({ environmentId, parentThreadId, read, leftSince: stay });
    const first = check(() => held);
    expect(await check(async () => AsyncResult.success({}))).toBe("pending");
    answer(AsyncResult.success({ [parentThreadId]: "Parent" }));
    expect(await first).toBe("open");
    expect(await check(async () => AsyncResult.success({}))).toBe("deleted");
  });
});
