import type { CodexRelayFailureReason } from "@t3tools/contracts";

/** What a failed send through a compatible endpoint means, by the reasons the endpoint check uses. */
export const RELAY_FAILURE_TEXT: Record<CodexRelayFailureReason, string> = {
  key_rejected: "兼容接口拒绝了密钥（401），请检查密钥。",
  forbidden: "兼容接口拒绝了这次访问（403），请检查密钥和请求头。",
  not_found:
    "兼容接口返回了 404，请检查地址和模型名称（OpenAI 兼容接口的地址通常以 /v1 结尾，Anthropic 兼容接口的通常不带 /v1）。",
  rate_limited: "兼容接口在限流（429），稍后再试。",
  request_rejected: "兼容接口不接受这次请求，请检查模型名称。",
  server_error: "兼容接口返回了服务端错误，请稍后重试。",
  unexpected_status: "兼容接口返回了意料之外的状态，请检查地址和密钥。",
  timeout: "兼容接口一直没有回应，请检查地址和网络。",
  connection: "连不上兼容接口，请检查地址和网络。",
};
