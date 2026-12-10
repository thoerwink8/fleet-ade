import {
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderFailureClass,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  classifyProviderError,
  type AlternativeReadyAgent,
  type ClassifyProviderErrorInput,
} from "./providerErrorClassification";

const alternativeClaude: AlternativeReadyAgent = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  displayName: "Claude",
};

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "error",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-24T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    ...overrides,
  };
}

describe("classifyProviderError", () => {
  it.each<{
    readonly name: string;
    readonly input: ClassifyProviderErrorInput;
    readonly expectedCategory: string;
    readonly expectedMessage: string;
    readonly expectedActionLabel: string | null;
    readonly expectedVariant: "warning" | "error";
  }>([
    {
      name: "classifies server auth_error failure",
      input: {
        agentName: "Codex",
        errorClass: "auth_error",
        errorCode: "api_error_401",
        rawError: '{"error":{"message":"401 Unauthorized"}}',
      },
      expectedCategory: "auth",
      expectedMessage: "Codex 需要重新登录",
      expectedActionLabel: "去登录",
      expectedVariant: "error",
    },
    {
      name: "classifies unauthenticated provider status",
      input: {
        agentName: "Codex",
        providerStatus: makeProvider({ auth: { status: "unauthenticated" } }),
        rawError: "Codex login expired.",
      },
      expectedCategory: "auth",
      expectedMessage: "Codex 需要重新登录",
      expectedActionLabel: "去登录",
      expectedVariant: "error",
    },
    {
      name: "classifies raw 401 when failure class is missing",
      input: {
        agentName: "Claude",
        rawError: "API Error: 401 Credentials expired.",
      },
      expectedCategory: "auth",
      expectedMessage: "Claude 需要重新登录",
      expectedActionLabel: "去登录",
      expectedVariant: "error",
    },
    {
      name: "classifies not_installed failure",
      input: {
        agentName: "Codex",
        errorClass: "not_installed",
        rawError: "spawn codex ENOENT",
      },
      expectedCategory: "not_installed",
      expectedMessage: "这台电脑上没装 Codex",
      expectedActionLabel: "查看安装方法",
      expectedVariant: "error",
    },
    {
      name: "classifies missing executable from provider status",
      input: {
        agentName: "Claude",
        providerStatus: makeProvider({
          driver: ProviderDriverKind.make("claudeAgent"),
          installed: false,
          auth: { status: "unknown" },
        }),
        rawError: "CLI not found in PATH.",
      },
      expectedCategory: "not_installed",
      expectedMessage: "这台电脑上没装 Claude",
      expectedActionLabel: "查看安装方法",
      expectedVariant: "error",
    },
    {
      name: "classifies usage limit with known reset time and alternative agent",
      input: {
        agentName: "Codex",
        errorClass: "usage_limit",
        errorCode: CHATGPT_USAGE_LIMIT_CODE,
        usageLimitResetAt: new Date(2026, 10, 24, 17, 30).toISOString(),
        timestampFormat: "24-hour",
        alternativeAgent: alternativeClaude,
        rawError: "usage limit exceeded",
      },
      expectedCategory: "usage_limit",
      expectedMessage: "Codex 用量到上限了，17:30 恢复",
      expectedActionLabel: "换用 Claude",
      expectedVariant: "warning",
    },
    {
      name: "hides switch button when no alternative agent exists",
      input: {
        agentName: "Codex",
        errorClass: "usage_limit",
        errorCode: CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
        usageLimitResetAt: new Date(2026, 10, 24, 17, 30).toISOString(),
        timestampFormat: "24-hour",
        alternativeAgent: null,
        rawError: "workspace usage limit",
      },
      expectedCategory: "usage_limit",
      expectedMessage: "Codex 用量到上限了，17:30 恢复",
      expectedActionLabel: null,
      expectedVariant: "warning",
    },
    {
      name: "classifies network failure with retry count",
      input: {
        agentName: "Codex",
        errorClass: "transport_error",
        retryCount: 5,
        rawError: "stream disconnected before completion",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Codex，已重试 5 次",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "classifies overloaded 529 service error without count",
      input: {
        agentName: "Claude",
        errorCode: "api_error_529",
        rawError: "Claude API is overloaded (529).",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Claude",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "keeps 403 permission error in other rather than guessing auth",
      input: {
        agentName: "Claude",
        errorClass: "permission_error" as OrchestrationV2ProviderFailureClass,
        errorCode: "api_error_403",
        rawError: "API Error: 403 Your organization does not have access.",
      },
      expectedCategory: "other",
      expectedMessage: "Claude 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "keeps Antigravity unknown restart auth out of auth category",
      input: {
        agentName: "Antigravity",
        providerStatus: makeProvider({
          driver: ProviderDriverKind.make("antigravity"),
          status: "warning",
          auth: { status: "unknown" },
        }),
        rawError: "Temporary check warning.",
      },
      expectedCategory: "other",
      expectedMessage: "Antigravity 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "keeps a missing project file (ENOENT) out of not_installed",
      input: {
        agentName: "Codex",
        rawError: "ENOENT: no such file or directory, open '/work/app.ts'",
      },
      expectedCategory: "other",
      expectedMessage: "Codex 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read a bare 401 inside tool output as a sign-in problem",
      input: { agentName: "Codex", rawError: "Tool output: parsed 401 rows from users.csv" },
      expectedCategory: "other",
      expectedMessage: "Codex 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read a bare 429 inside tool output as a usage limit",
      input: { agentName: "Claude", rawError: "Tool output: line 429 of build.log is empty" },
      expectedCategory: "other",
      expectedMessage: "Claude 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read a bare 503 inside tool output as an outage",
      input: { agentName: "Claude", rawError: "Tool output: wrote 503 bytes to out.bin" },
      expectedCategory: "other",
      expectedMessage: "Claude 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "names the generic agent without a stray space",
      input: { agentName: "智能体", errorClass: "transport_error", retryCount: 3 },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上智能体，已重试 3 次",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "tells a Claude process exit from a network failure by its code",
      input: {
        agentName: "Claude",
        errorClass: "transport_error",
        errorCode: "process_exited_nonzero",
        rawError: "Claude Code process exited with code 1.\nError: simulated crash",
      },
      expectedCategory: "process_exited",
      expectedMessage: "Claude 进程意外退出了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "tells a request nobody answered from a network failure by its code",
      input: {
        agentName: "Claude",
        errorClass: "transport_error",
        errorCode: "claude_request_unanswered",
        rawError: "Claude did not respond within 10 minutes.",
      },
      expectedCategory: "no_response",
      expectedMessage: "Claude 长时间没有回应",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "tells a refused request (404, unknown model) from a network failure",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError:
          'unexpected status 404 Not Found: magpie knows no model "gpt-6.1-sol"; did you mean gpt-6.1, url: http://127.0.0.1:1/v1/responses, request id: abc',
      },
      expectedCategory: "rejected",
      expectedMessage: "Codex 的请求被拒绝了",
      expectedActionLabel: null,
      expectedVariant: "error",
    },
    {
      name: "reads a refusal in an older failure stored as transport_error by its text",
      input: {
        agentName: "Codex",
        errorClass: "transport_error",
        retryCount: 5,
        rawError: "unexpected status 404 Not Found: magpie knows no model",
      },
      expectedCategory: "rejected",
      expectedMessage: "Codex 的请求被拒绝了",
      expectedActionLabel: null,
      expectedVariant: "error",
    },
    {
      name: "keeps a 502 reply a network failure",
      input: {
        agentName: "Codex",
        errorClass: "transport_error",
        rawError: "unexpected status 502 Bad Gateway: upstream down",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Codex",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "keeps a 429 reply a usage limit",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError: "unexpected status 429 Too Many Requests: slow down",
      },
      expectedCategory: "usage_limit",
      expectedMessage: "Codex 用量到上限了",
      expectedActionLabel: null,
      expectedVariant: "warning",
    },
    {
      name: "does not read a 404 inside tool output as a refused request",
      input: { agentName: "Codex", rawError: "Tool output: curl returned HTTP 404 for /missing" },
      expectedCategory: "other",
      expectedMessage: "Codex 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "tells an agent process that exited mid-turn from a network failure by its code",
      input: {
        agentName: "Grok",
        errorClass: "provider_error",
        errorCode: "process_exited_nonzero",
        rawError: "The provider process exited with code 1. Check the server logs, then retry.",
      },
      expectedCategory: "process_exited",
      expectedMessage: "Grok 进程意外退出了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "reads a refusal the server already judged provider_error by its structure, not as a connection code",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        errorCode: "httpConnectionFailed",
        rawError: "Provider turn failed.",
      },
      expectedCategory: "rejected",
      expectedMessage: "Codex 的请求被拒绝了",
      expectedActionLabel: null,
      expectedVariant: "error",
    },
    {
      name: "keeps a connection code with the transport class a network failure",
      input: {
        agentName: "Codex",
        errorClass: "transport_error",
        errorCode: "responseStreamConnectionFailed",
        rawError: "Provider turn failed.",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Codex",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "keeps a 408 reply a network failure",
      input: {
        agentName: "Codex",
        errorClass: "transport_error",
        rawError: "unexpected status 408 Request Timeout: slow",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Codex",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read another agent's MCP failure that quotes the words as a refused request",
      input: {
        agentName: "Gemini",
        errorClass: "provider_error",
        rawError: "MCP server failed: unexpected status 404 Not Found: no route",
      },
      expectedCategory: "other",
      expectedMessage: "Gemini 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read a stderr line under a process failure as a refused request",
      input: {
        agentName: "Claude",
        errorClass: "transport_error",
        rawError: "Claude Code process closed the stream.\nunexpected status 404 Not Found: x",
      },
      expectedCategory: "network_unavailable",
      expectedMessage: "连不上 Claude",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "does not read a Cursor request error that mentions the words as a refused request",
      input: {
        agentName: "Cursor",
        errorClass: "provider_error",
        rawError: "Request failed with unexpected status 404",
      },
      expectedCategory: "other",
      expectedMessage: "Cursor 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "tells an agent process that ended with exit code 0 from a network failure by its code",
      input: {
        agentName: "Grok",
        errorClass: "provider_error",
        errorCode: "process_exited",
        rawError: "The provider process exited with code 0. Check the server logs, then retry.",
      },
      expectedCategory: "process_exited",
      expectedMessage: "Grok 进程意外退出了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
    {
      name: "falls back to other when error text is ambiguous",
      input: {
        agentName: "Claude",
        errorClass: "provider_error",
        rawError: "Something went wrong while running tool step 3.",
      },
      expectedCategory: "other",
      expectedMessage: "Claude 出错了",
      expectedActionLabel: "再试一次",
      expectedVariant: "error",
    },
  ])(
    "$name",
    ({ input, expectedCategory, expectedMessage, expectedActionLabel, expectedVariant }) => {
      using _now = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 10, 24, 12, 0).getTime());
      const result = classifyProviderError(input);
      expect(result.category).toBe(expectedCategory);
      expect(result.message).toBe(expectedMessage);
      expect(result.action?.label ?? null).toBe(expectedActionLabel);
      expect(result.variant).toBe(expectedVariant);
      // A process exit shows only the process's own output lines; its status is in the description.
      if (input.rawError !== undefined && expectedCategory !== "process_exited") {
        expect(result.rawDetail).toContain(input.rawError);
      }
    },
  );

  it.each<{
    readonly name: string;
    readonly input: ClassifyProviderErrorInput;
    readonly description: RegExp;
    readonly detail: string | null;
  }>([
    {
      name: "keeps the sign-in steps and computer paths of an older failure out of view",
      input: {
        agentName: "Claude",
        errorClass: "auth_error",
        errorCode: "api_error_401",
        rawError:
          'Claude 无法完成认证。订阅登录请在此环境的机器上在 "D:\\work\\my app" 中、并把 CLAUDE_CONFIG_DIR 设为 "C:\\Users\\a\\.claude" 后运行 `claude auth login`，然后新建会话。',
      },
      description: /去登录/,
      detail: null,
    },
    {
      name: "removes computer paths from details that stay",
      input: {
        agentName: "Claude",
        errorClass: "auth_error",
        rawError: "Unauthorized while reading D:\\work\\app\\.credentials.json",
      },
      description: /去登录/,
      detail: "Unauthorized while reading <路径>",
    },
    {
      name: "explains an unclassified failure and carries diagnostics instead of the default English",
      input: {
        agentName: "Claude",
        errorClass: "unknown",
        errorCode: "sdk_result_error",
        rawError: "Provider turn failed.",
      },
      description: /没有归类的内部错误.*设置 → 诊断/,
      detail: "错误类型：unknown　错误码：sdk_result_error",
    },
    {
      name: "names the exit status and shows only the stderr lines of a process exit",
      input: {
        agentName: "Claude",
        errorCode: "process_exited_nonzero",
        rawError:
          "Claude Code process exited with code 1.\nfailed to open D:\\work\\app\\a.json\nboom",
      },
      description: /退出码 1.*不是网络问题/,
      detail: "进程输出的最后几行：\nfailed to open <路径>\nboom",
    },
    {
      name: "says what the far end refused and that it is not the network",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError:
          "unexpected status 404 Not Found: magpie knows no model gpt-6.1-sol, url: http://127.0.0.1:1/v1/responses, request id: abc",
      },
      description:
        /^对方回复了 404 Not Found，说：magpie knows no model gpt-6.1-sol。这不是网络问题/,
      detail:
        "unexpected status 404 Not Found: magpie knows no model gpt-6.1-sol, url: http://127.0.0.1:1/v1/responses, request id: abc",
    },
    {
      name: "gives no advice for a 400 beyond what it says and that it is not the network",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError:
          "unexpected status 400 Bad Request: This model's maximum context length is 400000 tokens",
      },
      description:
        /^对方回复了 400 Bad Request，说：This model's maximum context length is 400000 tokens。这不是网络问题.*精简后再试。$/,
      detail:
        "unexpected status 400 Bad Request: This model's maximum context length is 400000 tokens",
    },
    {
      name: "does not tell a 413 to check the model name",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError: "unexpected status 413 Payload Too Large: body too big",
      },
      description:
        /^对方回复了 413 Payload Too Large，说：body too big。这不是网络问题.*精简后再试。$/,
      detail: "unexpected status 413 Payload Too Large: body too big",
    },
    {
      name: "says only that the request was refused for a status it cannot advise on",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError: "unexpected status 418 I'm a teapot: no coffee",
      },
      description:
        /^对方拒绝了这次请求（418 I'm a teapot），说：no coffee。这不是网络问题，原样重试不会有变化。$/,
      detail: "unexpected status 418 I'm a teapot: no coffee",
    },
    {
      name: "leaves out a web page returned in place of a reason",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        rawError: "unexpected status 404 Not Found: <html><body>nope</body></html>",
      },
      description: /^对方回复了 404 Not Found。这不是网络问题.*请检查模型名和账号设置。$/,
      detail: "unexpected status 404 Not Found: <html><body>nope</body></html>",
    },
    {
      name: "says only that the request was refused when the status is not in the text",
      input: {
        agentName: "Codex",
        errorClass: "provider_error",
        errorCode: "responseStreamConnectionFailed",
        rawError: "Provider turn failed.",
      },
      description: /^对方拒绝了这次请求。这不是网络问题，原样重试不会有变化。$/,
      detail: "Provider turn failed.",
    },
    {
      name: "names the exit status 0 of an agent process",
      input: {
        agentName: "Grok",
        errorClass: "provider_error",
        errorCode: "process_exited",
        rawError: "The provider process exited with code 0. Check the server logs.",
      },
      description: /退出码 0.*不是网络问题/,
      detail: null,
    },
    {
      name: "names the signal when an agent process was killed",
      input: {
        agentName: "Grok",
        errorClass: "provider_error",
        errorCode: "process_killed_by_signal",
        rawError: "The provider process exited after signal SIGKILL. Check the server logs.",
      },
      description: /被信号 SIGKILL 终止.*不是网络问题/,
      detail: null,
    },
    {
      name: "tells a network failure it is the connection",
      input: {
        agentName: "Claude",
        errorClass: "provider_error",
        rawError: "API Error: Unable to connect to API (ECONNRESET)",
        retryCount: 3,
      },
      description: /网络连接中断/,
      detail: "API Error: Unable to connect to API (ECONNRESET)",
    },
  ])("describes the failure in Chinese and keeps details clean: $name", (row) => {
    const result = classifyProviderError(row.input);
    expect(result.description).toMatch(row.description);
    expect(result.rawDetail).toBe(row.detail);
  });

  it.each([
    ["key_rejected", "兼容接口拒绝了密钥（401），请检查密钥。", "error"],
    ["forbidden", "兼容接口拒绝了这次访问（403），请检查密钥和请求头。", "error"],
    [
      "not_found",
      "兼容接口返回了 404，请检查地址和模型名称（OpenAI 兼容接口的地址通常以 /v1 结尾，Anthropic 兼容接口的通常不带 /v1）。",
      "error",
    ],
    ["rate_limited", "兼容接口在限流（429），稍后再试。", "warning"],
    ["timeout", "兼容接口一直没有回应，请检查地址和网络。", "error"],
    ["connection", "连不上兼容接口，请检查地址和网络。", "error"],
  ] as const)(
    "tells a compatible endpoint failure by its reason (%s) and links to the instance",
    (reason, message, variant) => {
      const instanceId = ProviderInstanceId.make("relay_work");
      const result = classifyProviderError({
        agentName: "Relay",
        // What real Codex wrote: the endpoint's reply and the full address.
        rawError:
          "unexpected status 401 Unauthorized: SECRET-UPSTREAM-TEXT, url: https://r.example/v1/responses",
        errorClass: "auth_error",
        errorCode: "httpConnectionFailed",
        relay: { reason, instanceId },
      });
      expect(result.category).toBe("relay");
      expect(result.message).toBe(message);
      expect(result.variant).toBe(variant);
      expect(result.rawDetail).toBeNull();
      expect(result.action).toEqual({
        kind: "open_instance_settings",
        label: "去设置检查",
        instanceId,
      });
    },
  );

  it("sends a Claude compatible endpoint's 401 to the instance, not to the official login", () => {
    const input = {
      agentName: "Claude",
      rawError:
        "Claude 无法完成认证。订阅登录请在此环境的机器上运行 `claude auth login`，然后新建会话；API key 认证请检查此实例配置的凭证。",
      errorClass: "auth_error",
      errorCode: "api_error_401",
    } as const;
    const instanceId = ProviderInstanceId.make("claude_relay_work");
    const viaRelay = classifyProviderError({
      ...input,
      relay: { reason: "key_rejected", instanceId },
    });
    expect(viaRelay.category).toBe("relay");
    expect(viaRelay.message).not.toContain("登录");
    expect(viaRelay.action).toEqual({
      kind: "open_instance_settings",
      label: "去设置检查",
      instanceId,
    });
    expect(classifyProviderError(input).action?.kind).toBe("sign_in");
  });
});
