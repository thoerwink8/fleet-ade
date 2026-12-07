import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThreadDetailsUsage } from "./ThreadDetailsUsage";

function codexProvider(
  instanceId: string,
  checkedAt: string,
  windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "same@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows },
  };
}

it("filters expired windows when falling back to an older instance snapshot", async () => {
  const older = codexProvider("codex-old", "2026-01-01T01:00:00.000Z", [
    {
      id: "five_hour",
      kind: "session",
      label: "会话",
      usedPercent: 37,
      windowDurationMins: 300,
      resetsAt: "2026-01-01T05:00:00.000Z",
    },
    {
      id: "seven_day",
      kind: "weekly",
      label: "每周",
      usedPercent: 12,
      windowDurationMins: 7 * 24 * 60,
      resetsAt: "2099-01-01T00:00:00.000Z",
    },
  ]);
  const newer = codexProvider("codex-new", "2026-10-01T01:00:00.000Z", [
    {
      id: "seven_day",
      kind: "weekly",
      label: "每周",
      usedPercent: 5,
      windowDurationMins: 7 * 24 * 60,
      resetsAt: "2099-01-01T00:00:00.000Z",
    },
  ]);

  await using screen = await render(
    <ThreadDetailsUsage
      providerInstanceId={older.instanceId}
      providers={[older, newer]}
      sources={[]}
    />,
  );

  await expect.element(screen.getByText("88%")).toBeVisible();
  await expect.element(screen.getByText("63%")).not.toBeInTheDocument();
});
