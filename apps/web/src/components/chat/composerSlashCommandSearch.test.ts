import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { visibleProviderSlashCommands } from "./composerSlashCommandSearch";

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
