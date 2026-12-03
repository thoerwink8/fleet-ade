import { describe, expect, it } from "@effect/vitest";
import { parseCodexConfigProviders } from "./CodexConfigImport.ts";

describe("parseCodexConfigProviders", () => {
  it("reads providers without exposing credential values", () => {
    expect(
      parseCodexConfigProviders(
        `[model_providers.one]\nbase_url = \"https://one.test/v1\"\nenv_key = \"ONE_KEY\"\nwire_api = \"chat\"\nhttp_headers = { X-Trace = \"x\" }\nexperimental_bearer_token = \"secret\"\n\n[model_providers.two]\nbase_url = \"https://two.test\"`,
      ),
    ).toEqual([
      {
        name: "one",
        baseUrl: "https://one.test/v1",
        envKey: "ONE_KEY",
        wireApi: "chat",
        headerNames: ["X-Trace"],
        hasExperimentalBearerToken: true,
      },
      {
        name: "two",
        baseUrl: "https://two.test",
        headerNames: [],
        hasExperimentalBearerToken: false,
      },
    ]);
  });

  it("returns no providers for malformed or unrelated TOML", () => {
    expect(parseCodexConfigProviders("[broken\nnot = valid")).toEqual([]);
  });
});
