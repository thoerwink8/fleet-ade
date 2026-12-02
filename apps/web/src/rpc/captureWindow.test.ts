import { expect, it } from "vite-plus/test";
import { captureWindow } from "./captureWindow";

it("returns unsupported when a web window receives a screenshot request", async () => {
  expect(await captureWindow(undefined)).toEqual({ kind: "unsupported" });
});
