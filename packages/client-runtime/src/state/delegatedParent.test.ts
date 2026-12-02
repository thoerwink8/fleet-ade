import { ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { checkDelegatedParent } from "./delegatedParent.ts";

type Read = Parameters<typeof checkDelegatedParent>[0]["read"];
type Answer = Awaited<ReturnType<Read>>;

const parentThreadId = ThreadId.make("parent-thread");
const stay = () => false;

describe("checkDelegatedParent", () => {
  it("opens a parent its environment still has", async () => {
    const opening = await checkDelegatedParent({
      parentThreadId,
      read: async () => AsyncResult.success({ [parentThreadId]: "Parent" }),
      leftSince: stay,
    });
    expect(opening).toBe("open");
  });

  it("reports a parent deleted there, which is absent from the titles", async () => {
    const opening = await checkDelegatedParent({
      parentThreadId,
      read: async () => AsyncResult.success({}),
      leftSince: stay,
    });
    expect(opening).toBe("deleted");
  });

  it("reports a parent it could not read", async () => {
    const opening = await checkDelegatedParent({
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
});
