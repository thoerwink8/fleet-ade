import { CodexConfigImportError, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeCodexConfigEntry,
  describeCodexConfigImportFailure,
  describeCodexConfigImported,
} from "./codexConfigImport.logic";

const entry = { name: "relay", headerNames: [], hasExperimentalBearerToken: false } as const;

describe("describeCodexConfigEntry", () => {
  it.each([
    { label: "responses", wireApi: "responses", baseUrl: "https://a.test", importable: true },
    { label: "no wire_api", wireApi: undefined, baseUrl: "https://a.test", importable: true },
    { label: "chat", wireApi: "chat", baseUrl: "https://a.test", importable: false },
    { label: "no address", wireApi: "responses", baseUrl: undefined, importable: false },
  ])("marks $label importable=$importable", ({ wireApi, baseUrl, importable }) => {
    const view = describeCodexConfigEntry({
      ...entry,
      ...(wireApi === undefined ? {} : { wireApi }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
    });
    expect(view.importable).toBe(importable);
    expect(view.blocker === null).toBe(importable);
  });

  it("says Codex cannot use a chat provider", () => {
    expect(
      describeCodexConfigEntry({ ...entry, baseUrl: "https://a.test", wireApi: "chat" }).blocker,
    ).toContain("Codex 用不了");
  });

  it("describes where the key comes from without a value", () => {
    expect(
      describeCodexConfigEntry({ ...entry, hasExperimentalBearerToken: true }).keyNote,
    ).toContain("保存在这台电脑上");
    const envNote = describeCodexConfigEntry({ ...entry, envKey: "RELAY_KEY" }).keyNote;
    expect(envNote).toContain("RELAY_KEY");
    // The variable is read when the agent starts; it is not a key to type in again.
    expect(envNote).not.toContain("暂时用不了");
    expect(envNote).not.toContain("另填");
    expect(describeCodexConfigEntry(entry).keyNote).toBe("密钥：没有。");
  });

  it("lists header names only when there are some", () => {
    expect(describeCodexConfigEntry(entry).headerNote).toBeNull();
    expect(
      describeCodexConfigEntry({ ...entry, headerNames: ["X-A", "X-B"] }).headerNote,
    ).toContain("X-A、X-B");
  });
});

describe("describeCodexConfigImportFailure", () => {
  it("names the reason and the line of a TOML error", () => {
    const error = new CodexConfigImportError({
      reason: "invalid_toml",
      detail: "The Codex config is not valid TOML (line 7).",
    });
    expect(describeCodexConfigImportFailure(error)).toBe("Codex 配置文件格式有误。（第 7 行附近）");
  });

  it("tells a missing file from an unreadable one and from anything else", () => {
    const failure = (reason: CodexConfigImportError["reason"]) =>
      describeCodexConfigImportFailure(new CodexConfigImportError({ reason, detail: "x" }));
    expect(failure("file_not_found")).toContain("没有 Codex 配置文件");
    expect(failure("unreadable")).toContain("无法读取");
    expect(describeCodexConfigImportFailure(new Error("socket closed"))).toBe(
      "无法读取这台电脑上的 Codex 配置。",
    );
  });
});

describe("describeCodexConfigImported", () => {
  const instanceId = ProviderInstanceId.make("codex_relay");
  it("says whether a key was saved and which headers were left behind", () => {
    expect(
      describeCodexConfigImported({ instanceId, credential: "saved", skippedHeaderNames: [] }),
    ).toBe("密钥已保存在这台电脑上。");
    expect(
      describeCodexConfigImported({
        instanceId,
        credential: "environment",
        skippedHeaderNames: ["X-Env"],
      }),
    ).toContain("X-Env");
  });
});
