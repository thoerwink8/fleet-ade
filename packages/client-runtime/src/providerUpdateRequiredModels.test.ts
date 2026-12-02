import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatProviderUpdateRequiredNotice } from "./providerUpdateRequiredModels.ts";

const model = (slug: string, name: string, minVersion: string) => ({ slug, name, minVersion });

describe("formatProviderUpdateRequiredNotice", () => {
  it.each([
    [
      "codex",
      ["Alpha", "Beta", "Gamma"],
      "1.2.0",
      "请将 Codex 更新到 v1.2.0 或更高版本，以使用 Alpha、Beta 和 Gamma。",
    ],
    [
      "codex",
      ["Alpha", "Beta"],
      "1.2.0",
      "请将 Codex 更新到 v1.2.0 或更高版本，以使用 Alpha 和 Beta。",
    ],
    [
      "claudeAgent",
      ["Alpha"],
      "v1.0.0",
      "请将 Claude Code 更新到 v1.0.0 或更高版本，以使用 Alpha。",
    ],
  ])("%s names the runtime in Chinese and joins %j", (driver, names, version, notice) => {
    expect(
      formatProviderUpdateRequiredNotice({
        driver: ProviderDriverKind.make(driver),
        updateRequiredModels: names.map((name, index) =>
          model(name.toLowerCase(), name, index === names.length - 1 ? version : "1.0.0"),
        ),
      }),
    ).toBe(notice);
  });
});
