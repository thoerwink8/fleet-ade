import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "在 ChatGPT 中查看用量。" },
      externalUsage: { label: "ChatGPT 用量", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work · Desk, ChatGPT Personal · Desk"))
      .toBeVisible();
    await expect.element(screen.getByText("ChatGPT 用量")).toBeVisible();
    await expect.element(screen.getByText("用已连接的账户在 ChatGPT 中查看用量。")).toBeVisible();
  });
});

function quotaProvider(usedPercent: number, snapshotAt = checkedAt): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated", email: "ada@example.com" },
    checkedAt: snapshotAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: snapshotAt,
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "会话",
          usedPercent,
          windowDurationMins: 300,
          resetsAt: "2026-10-25T18:00:00.000Z",
        },
      ],
    },
  };
}

function quotaPresentations(usedPercent: number, snapshotAt = checkedAt) {
  return new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: { providers: [quotaProvider(usedPercent, snapshotAt)] },
      },
    ],
  ]);
}

const now = Date.parse(checkedAt);

describe("UsageLimitsPooled exhaustion projection", () => {
  it("shows the projected run-out time and hides it right after a reset", async () => {
    await using screen = await render(
      <UsageLimitsPooled presentations={quotaPresentations(90)} now={now} />,
    );
    await expect.element(screen.getByText(/按当前速度.*用完/)).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled
        presentations={quotaPresentations(90, "2026-10-25T13:10:00.000Z")}
        now={Date.parse("2026-10-25T13:10:00.000Z")}
      />,
    );
    await expect.element(screen.getByText(/按当前速度/)).not.toBeInTheDocument();
  });

  it("replaces bars with a stale notice once the reset passed", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={quotaPresentations(60)}
        now={Date.parse("2026-10-25T19:00:00.000Z")}
      />,
    );
    await expect.element(screen.getByText("Codex: 限额数据已过期，正在等待刷新。")).toBeVisible();
    await expect.element(screen.getByText("剩余 40%")).not.toBeInTheDocument();
  });

  it("shows one stale notice for accounts with the same display name", async () => {
    const first = quotaProvider(60);
    const second = {
      ...quotaProvider(70),
      instanceId: ProviderInstanceId.make("codex-2"),
      auth: { status: "authenticated" as const, email: "other@example.com" },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [first, second] },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse("2026-10-25T19:00:00.000Z")}
      />,
    );
    expect(
      screen.container.textContent?.match(/Codex: 限额数据已过期，正在等待刷新。/g),
    ).toHaveLength(1);
  });
});
