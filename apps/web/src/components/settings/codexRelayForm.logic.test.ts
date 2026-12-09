import { ProviderInstanceId, SETTINGS_SECRET_PLACEHOLDER } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { RELAY_PRESETS } from "./codexRelayPresets";
import {
  applyRelayPaste,
  customModelsFromText,
  describeRelayCheck,
  emptyRelayDraft,
  relayDraftFromConfig,
  relayFromDraft,
  withRelayAddress,
  setRelayHeaderSensitive,
  shouldRefreshModelsAfterTest,
  splitRelayPaste,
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

  it("keeps an imported environment variable name until a key is typed in", () => {
    const stored = { baseUrl: "http://127.0.0.1:3425/v1", apiKeyEnv: "RELAY_KEY", headers: [] };
    const fromConfig = relayDraftFromConfig(stored);
    expect(fromConfig.apiKeyEnv).toBe("RELAY_KEY");
    const kept = relayFromDraft(fromConfig);
    expect(kept.ok && kept.relay).toMatchObject({ apiKeyEnv: "RELAY_KEY" });
    const typed = relayFromDraft({ ...fromConfig, apiKey: "sk-typed" });
    expect(typed.ok && "apiKeyEnv" in typed.relay).toBe(false);
  });

  it("drops an imported variable name when the address changes, and keeps it otherwise", () => {
    const imported = {
      ...draft({ baseUrl: "https://relay.example.com/v1" }),
      apiKeyEnv: "RELAY_KEY",
    };
    expect(withRelayAddress(imported, "https://relay.example.com/v1 ").apiKeyEnv).toBe("RELAY_KEY");
    const moved = withRelayAddress(imported, "https://other.example.com/v1");
    expect(moved.baseUrl).toBe("https://other.example.com/v1");
    expect("apiKeyEnv" in moved).toBe(false);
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
    expect(relayFromDraft(draft({ baseUrl: "", apiKey: "sk-typed" }), "anthropic")).toMatchObject({
      ok: false,
      field: "address",
    });
  });

  it.each([undefined, "", "   "])(
    "does not let a Claude relay be saved or tested with the key %j",
    (apiKey) => {
      expect(
        relayFromDraft(draft({ baseUrl: "https://relay.example.com", apiKey }), "anthropic"),
      ).toMatchObject({ ok: false, field: "apiKey" });
      // Codex's local proxies may need none.
      expect(relayFromDraft(draft({ apiKey }))).toMatchObject({ ok: true });
    },
  );

  it("keeps a saved Claude key's placeholder", () => {
    expect(
      relayFromDraft(
        draft({ baseUrl: "https://relay.example.com", apiKey: SETTINGS_SECRET_PLACEHOLDER }),
        "anthropic",
      ),
    ).toMatchObject({ ok: true });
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

describe("splitRelayPaste", () => {
  const url = "https://api.example.com/v1";
  const key = "sk-test-0123456789abcdef";

  it.each([
    ["two lines, address first", `${url}\n${key}`],
    ["two lines, key first", `${key}\r\n${url}\r\n`],
    ["KEY=value lines", `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=${key}`],
    ["export and quotes", `export OPENAI_BASE_URL="${url}"\nexport OPENAI_API_KEY='${key}'`],
    ["name: value lines", `base_url: ${url}\napi_key: ${key}`],
    ["bearer header line", `${url}\nAuthorization: Bearer ${key}`],
    ["JSON object", JSON.stringify({ base_url: url, api_key: key })],
    ["nested JSON", JSON.stringify({ provider: { baseURL: url, apiKey: key } })],
    ["JSON fragment", `"base_url": "${url}",\n"api_key": "${key}"`],
    ["one line, space separated", `${url} ${key}`],
  ])("splits %s", (_name, text) => {
    expect(splitRelayPaste(text)).toEqual({ baseUrl: url, apiKey: key });
  });

  it("reports only the address when there is no key", () => {
    expect(splitRelayPaste(url)).toEqual({ baseUrl: url });
    expect(splitRelayPaste(`OPENAI_BASE_URL=${url}`)).toEqual({ baseUrl: url });
  });

  it("reports only the key when there is no address", () => {
    expect(splitRelayPaste(key)).toEqual({ apiKey: key });
    expect(splitRelayPaste(`OPENAI_API_KEY=${key}`)).toEqual({ apiKey: key });
  });

  it("leaves out a field it cannot decide", () => {
    expect(splitRelayPaste(`${url}\nhttps://other.example.com/v1\n${key}`)).toEqual({
      apiKey: key,
    });
    expect(splitRelayPaste(`${url}\nOPENAI_API_KEY=${key}\nOTHER_TOKEN=tok-9876543210`)).toEqual({
      baseUrl: url,
    });
  });

  it("does not fall back to a loose token when two named keys disagree", () => {
    expect(
      splitRelayPaste(
        `${url}\nOPENAI_API_KEY=${key}\nBACKUP_API_KEY=sk-other-9876543210\nloose-token-abcdef`,
      ),
    ).toEqual({ baseUrl: url });
  });

  it("drops a bare Bearer prefix", () => {
    expect(splitRelayPaste(`${url}\nBearer ${key}`)).toEqual({ baseUrl: url, apiKey: key });
  });

  it("finds nothing in text that is neither", () => {
    expect(splitRelayPaste("")).toEqual({});
    expect(splitRelayPaste("请把地址和密钥发给我")).toEqual({});
    expect(splitRelayPaste("hello world")).toEqual({});
  });
});

describe("applyRelayPaste", () => {
  it("fills address and key and keeps the headers", () => {
    const headers = [{ id: "h", name: "X-Team", value: "blue", sensitive: false }];
    expect(
      applyRelayPaste(draft({ baseUrl: "", headers }), "https://a.example.com/v1\nsk-abcdefgh1234"),
    ).toEqual({ baseUrl: "https://a.example.com/v1", apiKey: "sk-abcdefgh1234", headers });
  });

  it("returns null unless both are found, so the paste lands as typed", () => {
    expect(applyRelayPaste(draft(), "https://a.example.com/v1")).toBeNull();
    expect(applyRelayPaste(draft(), "sk-abcdefgh1234")).toBeNull();
    expect(applyRelayPaste(draft(), "随便一段话")).toBeNull();
  });
});

describe("RELAY_PRESETS", () => {
  it("lists addresses the form accepts, each with a source", () => {
    for (const preset of RELAY_PRESETS) {
      expect(relayFromDraft(draft({ baseUrl: preset.baseUrl })).ok).toBe(true);
      expect(preset.source).toMatch(/^https:\/\//);
    }
    expect(new Set(RELAY_PRESETS.map((preset) => preset.baseUrl)).size).toBe(RELAY_PRESETS.length);
  });
});
