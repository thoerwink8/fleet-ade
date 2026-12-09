import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ownWindowPlan } from "./ui.ts";

const flags = {
  path: Option.none<string>(),
  width: Option.none<number>(),
  height: Option.none<number>(),
  colorScheme: Option.none<"light" | "dark">(),
};

it.effect("turns the flags of one shot into a plan, and checks them like any plan", () =>
  Effect.gen(function* () {
    expect(
      yield* ownWindowPlan({
        path: Option.some("/usage"),
        width: Option.some(820),
        height: Option.some(700),
        colorScheme: Option.some("dark"),
      }),
    ).toEqual({ paths: ["/usage"], widths: [820], height: 700, colorSchemes: ["dark"] });
    expect(yield* ownWindowPlan(flags)).toEqual({ paths: ["/"] });

    for (const bad of [
      { path: Option.some("//host") },
      { path: Option.some("https://host/") },
      { width: Option.some(5) },
      { height: Option.some(100_000) },
    ]) {
      const error = yield* Effect.flip(ownWindowPlan({ ...flags, ...bad }));
      expect(error.detail).toContain("Invalid option");
    }
  }),
);
