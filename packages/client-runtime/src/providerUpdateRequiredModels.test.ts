import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatProviderUpdateRequiredNotice } from "./providerUpdateRequiredModels.ts";

const model = (slug: string, name: string, minVersion: string) => ({ slug, name, minVersion });

describe("formatProviderUpdateRequiredNotice", () => {
  it("names the runtime in Chinese and joins model names with 和", () => {
    expect(
      formatProviderUpdateRequiredNotice({
        driver: ProviderDriverKind.make("codex"),
        updateRequiredModels: [
          model("a", "Alpha", "1.0.0"),
          model("b", "Beta", "1.2.0"),
          model("c", "Gamma", "1.1.0"),
        ],
      }),
    ).toBe("请将 Codex 更新到 v1.2.0 或更高版本，以使用 Alpha、Beta 和 Gamma。");
    expect(
      formatProviderUpdateRequiredNotice({
        driver: ProviderDriverKind.make("codex"),
        updateRequiredModels: [model("a", "Alpha", "1.0.0"), model("b", "Beta", "1.2.0")],
      }),
    ).toBe("请将 Codex 更新到 v1.2.0 或更高版本，以使用 Alpha 和 Beta。");
    expect(
      formatProviderUpdateRequiredNotice({
        driver: ProviderDriverKind.make("claudeAgent"),
        updateRequiredModels: [model("a", "Alpha", "v1.0.0")],
      }),
    ).toBe("请将 Claude Code 更新到 v1.0.0 或更高版本，以使用 Alpha。");
  });
});
