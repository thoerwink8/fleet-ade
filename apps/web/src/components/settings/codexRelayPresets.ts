export interface RelayPreset {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  /** The provider's own page that shows this address serving the Responses protocol. */
  readonly source: string;
}

/** Only providers whose official docs say `/responses` is served at this address belong here. */
export const RELAY_PRESETS: ReadonlyArray<RelayPreset> = [
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    source: "https://openrouter.ai/docs/api_reference/responses/overview",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    source: "https://api-docs.deepseek.com/guides/responses_api/",
  },
  {
    id: "kimi",
    label: "Kimi 国际站",
    baseUrl: "https://api.moonshot.ai/v1",
    source: "https://platform.kimi.ai/docs/guide/codex-kimi.md",
  },
  {
    id: "kimi-cn",
    label: "Kimi 国内站",
    baseUrl: "https://api.moonshot.cn/v1",
    source: "https://platform.moonshot.cn/docs/guide/codex-kimi",
  },
  {
    id: "glm",
    label: "GLM（智谱）",
    baseUrl: "https://open.bigmodel.cn/api/v1",
    source: "https://docs.bigmodel.cn/cn/guide/develop/responses/introduction",
  },
];
