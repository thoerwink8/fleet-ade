import { ProviderInstanceId, SETTINGS_SECRET_PLACEHOLDER } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  customModelsFromText,
  describeRelayCheck,
  emptyRelayDraft,
  relayDraftFromConfig,
  relayFromDraft,
  setRelayHeaderSensitive,
  shouldRefreshModelsAfterTest,
  type RelayFormDraft,
} from "./codexRelayForm.logic";

const draft = (overrides: Partial<RelayFormDraft> = {}): RelayFormDraft => ({
  ...emptyRelayDraft(),
  baseUrl: "http://127.0.0.1:3425/v1/",
  ...overrides,
});

describe("relayFromDraft", () => {
  it("turns the form's values into the relay the server stores", () => {
    const result = relayFromDraft(
      draft({
        apiKey: "sk-typed",
        headers: [
          { id: "a", name: "X-Team", value: "blue", sensitive: false },
          { id: "b", name: "X-Token", value: "t0k", sensitive: true },
          { id: "c", name: "", value: "ignored", sensitive: false },
        ],
      }),
    );
    expect(result).toEqual({
      ok: true,
      relay: {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "sk-typed",
        headers: [
          { name: "X-Team", value: "blue", sensitive: false },
          { name: "X-Token", value: "t0k", sensitive: true },
        ],
      },
    });
  });

  it("omits an empty key so a local proxy needs none", () => {
    const result = relayFromDraft(draft({ apiKey: "" }));
    expect(result.ok && "apiKey" in result.relay).toBe(false);
  });

  it("passes a saved credential's placeholder through, never an empty value", () => {
    const result = relayFromDraft(
      draft({
        apiKey: SETTINGS_SECRET_PLACEHOLDER,
        headers: [
          { id: "b", name: "X-Token", value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true },
        ],
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      relay: {
        apiKey: SETTINGS_SECRET_PLACEHOLDER,
        headers: [{ value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true }],
      },
    });
  });

  it.each([
    ["", "address"],
    ["ftp://relay.test/v1", "address"],
    ["https://user:pw@relay.test/v1", "address"],
    ["https://relay.test/v1?x=1", "address"],
  ])("rejects the address %j", (baseUrl, field) => {
    const result = relayFromDraft(draft({ baseUrl }));
    expect(result).toMatchObject({ ok: false, field });
  });

  it.each([
    ["Authorization", "header"],
    ["bad name", "header"],
  ])("rejects the header name %j", (name, field) => {
    const result = relayFromDraft(
      draft({ headers: [{ id: "a", name, value: "v", sensitive: false }] }),
    );
    expect(result).toMatchObject({ ok: false, field });
  });

  it("rejects two headers that differ only in case", () => {
    const result = relayFromDraft(
      draft({
        headers: [
          { id: "a", name: "X-A", value: "1", sensitive: false },
          { id: "b", name: "x-a", value: "2", sensitive: false },
        ],
      }),
    );
    expect(result).toMatchObject({ ok: false, field: "header" });
  });

  it("gives Claude Code an address and a key only, whatever rows the form still holds", () => {
    const result = relayFromDraft(
      draft({
        baseUrl: "https://relay.example.com/",
        apiKey: "sk-typed",
        headers: [{ id: "a", name: "X-Team", value: "blue", sensitive: false }],
      }),
      "anthropic",
    );
    expect(result).toEqual({
      ok: true,
      relay: { baseUrl: "https://relay.example.com", apiKey: "sk-typed" },
    });
    expect(relayFromDraft(draft({ baseUrl: "" }), "anthropic")).toMatchObject({
      ok: false,
      field: "address",
    });
  });
});

describe("relayDraftFromConfig", () => {
  it("reads the stored relay, placeholders included, and gives each header a row id", () => {
    const seeded = relayDraftFromConfig({
      baseUrl: "https://relay.test/v1",
      apiKey: SETTINGS_SECRET_PLACEHOLDER,
      headers: [
        { name: "X-A", value: "1", sensitive: false },
        { name: "X-B", value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true },
      ],
    });
    expect(seeded.baseUrl).toBe("https://relay.test/v1");
    expect(seeded.apiKey).toBe(SETTINGS_SECRET_PLACEHOLDER);
    expect(seeded.headers.map(({ id: _id, ...row }) => row)).toEqual([
      { name: "X-A", value: "1", sensitive: false },
      { name: "X-B", value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true },
    ]);
    expect(new Set(seeded.headers.map((row) => row.id)).size).toBe(2);
  });

  it("round-trips through relayFromDraft unchanged", () => {
    const stored = {
      baseUrl: "https://relay.test/v1",
      apiKey: SETTINGS_SECRET_PLACEHOLDER,
      headers: [{ name: "X-B", value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true }],
    };
    expect(relayFromDraft(relayDraftFromConfig(stored))).toEqual({ ok: true, relay: stored });
  });
});

describe("setRelayHeaderSensitive", () => {
  it("drops a saved value's placeholder when the header stops being sensitive", () => {
    const row = { id: "a", name: "X-B", value: SETTINGS_SECRET_PLACEHOLDER, sensitive: true };
    expect(setRelayHeaderSensitive(row, false)).toEqual({ ...row, value: "", sensitive: false });
  });

  it("keeps a typed value when it becomes sensitive", () => {
    const row = { id: "a", name: "X-B", value: "typed", sensitive: false };
    expect(setRelayHeaderSensitive(row, true)).toEqual({ ...row, sensitive: true });
  });
});

describe("customModelsFromText", () => {
  it("takes one model per line or comma, trimmed and without repeats", () => {
    expect(customModelsFromText(" group/ds-free \n\ngpt-x, group/ds-free ,")).toEqual([
      "group/ds-free",
      "gpt-x",
    ]);
  });
});

describe("describeRelayCheck", () => {
  it.each([
    [{ status: "available", reason: "ok" }, "ok", "可用"],
    [{ status: "available", reason: "rate_limited" }, "ok", "可用"],
    [{ status: "unreachable", reason: "connection" }, "error", "连不上"],
    [{ status: "unreachable", reason: "not_found" }, "error", "连不上"],
    [{ status: "unauthorized", reason: "key_rejected" }, "error", "认证失败"],
  ] as const)("shows %j as %s with the title %s", (result, tone, title) => {
    const shown = describeRelayCheck(result);
    expect(shown.tone).toBe(tone);
    expect(shown.title).toBe(title);
    expect(shown.detail.length).toBeGreaterThan(0);
  });
});

describe("describeRelayCheck for Claude Code's endpoint", () => {
  it("names /v1/messages, not /responses, when the address has no such path", () => {
    const result = { status: "unreachable", reason: "not_found" } as const;
    expect(describeRelayCheck(result, "anthropic").detail).toContain("/v1/messages");
    expect(describeRelayCheck(result).detail).toContain("/responses");
  });
});

describe("shouldRefreshModelsAfterTest", () => {
  const saved = ProviderInstanceId.make("codex_relay");

  it.each([
    [{ status: "available", reason: "ok" }, true],
    [{ status: "available", reason: "rate_limited" }, true],
    [{ status: "unreachable", reason: "connection" }, false],
    [{ status: "unreachable", reason: "not_found" }, false],
    [{ status: "unauthorized", reason: "key_rejected" }, false],
  ] as const)("for a saved instance and the result %j is %s", (result, expected) => {
    expect(shouldRefreshModelsAfterTest(result, saved)).toBe(expected);
  });

  it("is false for an instance that is not saved yet", () => {
    expect(shouldRefreshModelsAfterTest({ status: "available", reason: "ok" }, undefined)).toBe(
      false,
    );
  });
});
