import type { CodexConfigProvider } from "@t3tools/contracts";

export interface CodexEndpointOption {
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
}

/** The value that means "no endpoint": Codex signs in with an account, as it always has. */
export const CODEX_ACCOUNT_LOGIN = "";

/**
 * What the endpoint list offers: the account login first, then each provider of the Codex config
 * by name. Only names come from the server, so nothing here can show a key. The one already
 * saved stays in the list even when the config no longer has it, so the choice is never silently lost.
 */
export function buildCodexEndpointOptions(
  entries: ReadonlyArray<CodexConfigProvider>,
  selected: string,
): ReadonlyArray<CodexEndpointOption> {
  const options: Array<CodexEndpointOption> = [
    { value: CODEX_ACCOUNT_LOGIN, label: "账号登录（默认）", disabled: false },
  ];
  for (const entry of entries) {
    const unusable = entry.wireApi !== undefined && entry.wireApi !== "responses";
    options.push({
      value: entry.name,
      label: unusable ? `${entry.name}（Codex 用不了：协议是 ${entry.wireApi}）` : entry.name,
      disabled: unusable && entry.name !== selected,
    });
  }
  if (selected !== CODEX_ACCOUNT_LOGIN && !entries.some((entry) => entry.name === selected)) {
    options.push({ value: selected, label: `${selected}（配置里没有）`, disabled: false });
  }
  return options;
}

/** The instance config with the endpoint set; choosing the account login removes the key. */
export function withCodexEndpoint(
  config: Record<string, unknown> | undefined,
  name: string,
): Record<string, unknown> {
  const { modelProvider: _drop, ...rest } = config ?? {};
  return name === CODEX_ACCOUNT_LOGIN ? rest : { ...rest, modelProvider: name };
}

export function readCodexEndpoint(config: unknown): string {
  if (config === null || typeof config !== "object") return CODEX_ACCOUNT_LOGIN;
  const value = (config as Record<string, unknown>).modelProvider;
  return typeof value === "string" ? value.trim() : CODEX_ACCOUNT_LOGIN;
}
