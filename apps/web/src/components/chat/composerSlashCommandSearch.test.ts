import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  searchSlashCommandItems,
  visibleProviderSlashCommands,
} from "./composerSlashCommandSearch";

const mcpItem = (driver: string) => ({
  id: `provider-slash-command:${driver}:mcp`,
  type: "provider-slash-command" as const,
  provider: ProviderDriverKind.make(driver),
  command: { name: "mcp", description: "provider" },
  label: "/mcp",
  description: "provider",
});

describe("visibleProviderSlashCommands", () => {
  it.each(["claudeAgent", "codex"])("hides the agent's /mcp for %s", (driver) => {
    expect(
      visibleProviderSlashCommands([mcpItem(driver)], ProviderDriverKind.make(driver), {
        compactSlashCommandAvailable: false,
        freshSessionAvailable: false,
      }),
    ).toEqual([]);
  });

  it.each(["grok", "antigravity", "acpRegistry"])("keeps the agent's /mcp for %s", (driver) => {
    const item = mcpItem(driver);
    expect(
      visibleProviderSlashCommands([item], ProviderDriverKind.make(driver), {
        compactSlashCommandAvailable: false,
        freshSessionAvailable: false,
      }),
    ).toEqual([item]);
  });
});

describe("slash command aliases", () => {
  const side = {
    id: "slash:side",
    type: "slash-command" as const,
    command: "side" as const,
    aliases: ["btw"],
    label: "/side",
    description: "在新的侧聊中问一个旁支问题",
  };
  const model = {
    id: "slash:model",
    type: "slash-command" as const,
    command: "model" as const,
    label: "/model",
    description: "切换回复模型",
  };

  it("finds /side by its alias without listing the alias as its own row", () => {
    expect(searchSlashCommandItems([model, side], "").map((item) => item.id)).toEqual([
      "slash:model",
      "slash:side",
    ]);
    expect(searchSlashCommandItems([model, side], "btw").map((item) => item.id)).toEqual([
      "slash:side",
    ]);
  });
});
