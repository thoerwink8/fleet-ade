import { describe, expect, it } from "vite-plus/test";

import {
  buildCodexEndpointOptions,
  readCodexEndpoint,
  withCodexEndpoint,
} from "./codexEndpoint.logic";

const entry = { headerNames: [], hasExperimentalBearerToken: true } as const;

describe("buildCodexEndpointOptions", () => {
  it("offers the account login first and then only the names of the config's providers", () => {
    const options = buildCodexEndpointOptions(
      [
        { ...entry, name: "mirasim", baseUrl: "http://127.0.0.1:1/v1", envKey: "SOME_KEY_VAR" },
        { ...entry, name: "magpie", wireApi: "responses" },
      ],
      "",
    );
    expect(options.map((option) => option.value)).toEqual(["", "mirasim", "magpie"]);
    expect(options[0]?.label).toBe("账号登录（默认）");
    // Names only: not the address, not the variable, nothing of the credential.
    expect(JSON.stringify(options)).not.toContain("127.0.0.1");
    expect(JSON.stringify(options)).not.toContain("SOME_KEY_VAR");
  });

  it("disables a provider Codex cannot use, unless it is the one already chosen", () => {
    const chat = { ...entry, name: "old", wireApi: "chat" };
    expect(buildCodexEndpointOptions([chat], "")[1]).toMatchObject({ disabled: true });
    expect(buildCodexEndpointOptions([chat], "old")[1]).toMatchObject({ disabled: false });
  });

  it("keeps a saved choice the config no longer has, and says so", () => {
    const options = buildCodexEndpointOptions([{ ...entry, name: "a" }], "gone");
    expect(options.at(-1)).toEqual({ value: "gone", label: "gone（配置里没有）", disabled: false });
  });
});

describe("withCodexEndpoint", () => {
  it("sets the name and leaves the rest of the config alone", () => {
    expect(withCodexEndpoint({ binaryPath: "codex" }, "mirasim")).toEqual({
      binaryPath: "codex",
      modelProvider: "mirasim",
    });
  });

  it("removes the key for the account login, so old configs stay as they were", () => {
    expect(withCodexEndpoint({ binaryPath: "codex", modelProvider: "x" }, "")).toEqual({
      binaryPath: "codex",
    });
    expect(withCodexEndpoint(undefined, "")).toEqual({});
  });
});

describe("readCodexEndpoint", () => {
  it("reads the saved name and treats anything else as the account login", () => {
    expect(readCodexEndpoint({ modelProvider: " mirasim " })).toBe("mirasim");
    expect(readCodexEndpoint({})).toBe("");
    expect(readCodexEndpoint(undefined)).toBe("");
    expect(readCodexEndpoint({ modelProvider: 3 })).toBe("");
  });
});
