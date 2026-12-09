import { expect } from "e2e";

import { test } from "./t3.ts";

test("A seeded thread opens by its link and shows its history", async ({ t3, screen }) => {
  const project = await t3.project("demo");
  const thread = await t3.thread({
    project,
    title: "Earlier work",
    messages: ["first", "second"],
  });
  await t3.open(thread);
  await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();

  // One command shoots the thread at three widths in both color schemes; the manifest is the check.
  const shots = await t3.shoot({
    paths: [await t3.threadPath(thread)],
    widths: [1440, 820, 390],
    colorSchemes: ["light", "dark"],
  });
  expect(shots.shots).toHaveLength(6);
  expect(
    shots.shots.flatMap((shot) => shot.console.filter((entry) => entry.level === "error")),
  ).toEqual([]);
});
