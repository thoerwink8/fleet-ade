import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderFailureRelay,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";

import { scrubLocalPaths } from "@t3tools/shared/localPaths";

import { formatUpcomingTimestamp } from "../../timestampFormat";
import { RELAY_FAILURE_TEXT } from "./relayFailureText";

export type ClassifiedProviderErrorCategory =
  | "auth"
  | "not_installed"
  | "usage_limit"
  | "network_unavailable"
  | "process_exited"
  | "no_response"
  | "relay"
  | "rejected"
  | "other";

export type ClassifiedProviderErrorAction =
  | { readonly kind: "sign_in"; readonly label: "去登录" }
  | { readonly kind: "install_help"; readonly label: "查看安装方法" }
  | {
      readonly kind: "switch_agent";
      readonly label: string;
      readonly targetInstanceId: ProviderInstanceId;
    }
  | { readonly kind: "retry"; readonly label: "再试一次" }
  | {
      readonly kind: "open_instance_settings";
      readonly label: "去设置检查";
      readonly instanceId: ProviderInstanceId;
    };

export interface AlternativeReadyAgent {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
}

export interface ClassifyProviderErrorInput {
  readonly agentName: string;
  readonly rawError?: string | null;
  readonly errorClass?: OrchestrationV2ProviderFailureClass | null;
  readonly errorCode?: string | null;
  /** Set when the failed send went to a compatible endpoint: it names the reason and the instance to check. */
  readonly relay?: OrchestrationV2ProviderFailureRelay | null;
  readonly retryCount?: number | null;
  readonly usageLimitResetAt?: string | null;
  readonly providerStatus?: Pick<ServerProvider, "driver" | "installed" | "auth" | "status"> | null;
  readonly alternativeAgent?: AlternativeReadyAgent | null;
  readonly timestampFormat?: TimestampFormat;
}

export interface ClassifiedProviderError {
  readonly category: ClassifiedProviderErrorCategory;
  readonly variant: "warning" | "error";
  readonly message: string;
  /** One Chinese sentence under the title: what happened and whether trying again helps. */
  readonly description: string | null;
  /** The original text and diagnostics, with computer paths removed; shown only in the expandable details. */
  readonly rawDetail: string | null;
  readonly action: ClassifiedProviderErrorAction | null;
}

interface ClassificationRuleContext {
  readonly normalizedRawError: string;
  readonly errorClass: OrchestrationV2ProviderFailureClass | null;
  readonly errorCode: string | null;
  readonly providerStatus: Pick<ServerProvider, "driver" | "installed" | "auth" | "status"> | null;
}

interface ClassificationRule {
  readonly category: Exclude<ClassifiedProviderErrorCategory, "other" | "relay">;
  readonly matches: (ctx: ClassificationRuleContext) => boolean;
}

const NOT_INSTALLED_ERROR_PATTERN =
  /\bspawn\s+\S+\s+ENOENT\b|command not found|executable.*not found|cli.*not found|not installed|未安装|未在\s*PATH/i;
const FORBIDDEN_PATTERN = /\b403\b|\bforbidden\b|permission denied/i;
const AUTH_ERROR_PATTERN =
  /(?:status(?:\s+code)?|http|code|error)\W{0,3}401\b|\b401\s+(?:unauthorized|error)\b|\bunauthorized\b|invalid_api_key|invalid api key|token(?:\s+has)?\s+expired|expired\s+token|authentication[_\s]+failed|authentication[_\s]+required|credentials?\s+expired|not signed in|please sign in|run `claude auth login`|重新登录|未登录|需要登录/i;
const USAGE_LIMIT_PATTERN =
  /(?:status(?:\s+code)?|http|code|error)\W{0,3}429\b|\b429\s+too many|rate[_ ]limit|usage[_ ]limit|quota[_ ]exhausted|QUOTA_EXHAUSTED|too many requests|用量(?:已)?到?上限|已达到.*用量上限/i;
// A 4xx reply Codex words this way means the far end answered and said no. Anchored to the start:
// other agents quote the words inside their own errors (an MCP server failing, a stderr line).
const REJECTED_REPLY_PATTERN = /^unexpected status (4\d\d)\b([^:\n]*)(?::\s*([^\n]*))?/i;
// A 4xx reply keeps Codex's connection code but the server judges it provider_error; a real
// connection failure is never provider_error with these codes.
const REPLIED_CONNECTION_CODE_PATTERN = /^(?:httpConnection|responseStream)/;
// Sign-in, permission, retry-later and limit have their own meaning and are not a refusal.
const NOT_A_REFUSAL_STATUSES = new Set(["401", "403", "408", "429"]);
const NETWORK_ERROR_PATTERN =
  /\b(?:ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|fetch failed|network error|connection closed|stream disconnected|(?:status(?:\s+code)?|http|code|error)\W{0,3}(?:502|503|504|529)\b|\((?:502|503|504|529)\)|service unavailable|overloaded/i;

const PROCESS_EXIT_ERROR_CODES = new Set([
  "process_exited",
  "process_exited_nonzero",
  "process_killed_by_signal",
]);
const NO_RESPONSE_ERROR_CODES = new Set(["claude_request_unanswered"]);
const AUTH_ERROR_CODES = new Set(["api_error_401", "unauthorized", "invalidApiKey", "-32000"]);
const USAGE_LIMIT_CODES = new Set([
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  "api_error_429",
  "usageLimitExceeded",
  "rateLimitExceeded",
  "RESOURCE_EXHAUSTED",
]);
const NETWORK_ERROR_CODES = new Set([
  "api_error_502",
  "api_error_503",
  "api_error_504",
  "api_error_529",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "overloaded",
]);

function isAntigravityUnknownAuthStatus(
  status: Pick<ServerProvider, "driver" | "installed" | "auth" | "status"> | null,
): boolean {
  return (
    status !== null &&
    status.driver === "antigravity" &&
    status.installed &&
    status.auth.status === "unknown"
  );
}

/** The status (when the text names one) and reason of a 4xx reply that refused the request. */
function rejectedReply(ctx: {
  readonly normalizedRawError: string;
  readonly errorClass: OrchestrationV2ProviderFailureClass | null;
  readonly errorCode: string | null;
}): {
  readonly status: string | null;
  readonly code: string | null;
  readonly reason: string;
} | null {
  const match = REJECTED_REPLY_PATTERN.exec(ctx.normalizedRawError);
  const code = match?.[1];
  if (code !== undefined && NOT_A_REFUSAL_STATUSES.has(code)) return null;
  const structural =
    ctx.errorClass === "provider_error" &&
    ctx.errorCode !== null &&
    REPLIED_CONNECTION_CODE_PATTERN.test(ctx.errorCode);
  if (code === undefined) {
    return structural ? { status: null, code: null, reason: "" } : null;
  }
  // Codex appends the address and request id after the reason; neither helps the reader. A web page
  // in place of a reason says nothing.
  const reason = (match?.[3] ?? "").split(/,\s*(?:url|request[ _]id|cf-ray)\b/i)[0]?.trim() ?? "";
  const statusText = (match?.[2] ?? "").trim();
  return {
    status: statusText.length > 0 ? `${code} ${statusText}` : code,
    code,
    reason: reason.startsWith("<") ? "" : reason.length > 200 ? `${reason.slice(0, 200)}…` : reason,
  };
}

/**
 * Pure table-driven classification rules for provider failures and provider status banners.
 * Rules are ordered from most specific (missing binary, authentication, quota limit) to
 * transient network failures; anything ambiguous falls through to `"other"`.
 */
const PROVIDER_ERROR_CLASSIFICATION_RULES: ReadonlyArray<ClassificationRule> = [
  {
    category: "process_exited",
    matches: (ctx) => ctx.errorCode !== null && PROCESS_EXIT_ERROR_CODES.has(ctx.errorCode),
  },
  {
    category: "no_response",
    matches: (ctx) => ctx.errorCode !== null && NO_RESPONSE_ERROR_CODES.has(ctx.errorCode),
  },
  {
    category: "not_installed",
    matches: (ctx) =>
      ctx.errorClass === "not_installed" ||
      ctx.providerStatus?.installed === false ||
      ctx.errorCode === "ENOENT" ||
      NOT_INSTALLED_ERROR_PATTERN.test(ctx.normalizedRawError),
  },
  {
    category: "auth",
    matches: (ctx) => {
      if (ctx.errorClass === "permission_error" || ctx.errorCode === "api_error_403") {
        return false;
      }
      if (ctx.errorClass === "auth_error") {
        return true;
      }
      if (
        ctx.providerStatus !== null &&
        ctx.providerStatus.auth.status === "unauthenticated" &&
        !isAntigravityUnknownAuthStatus(ctx.providerStatus)
      ) {
        return true;
      }
      if (ctx.errorCode !== null && AUTH_ERROR_CODES.has(ctx.errorCode)) {
        return true;
      }
      if (FORBIDDEN_PATTERN.test(ctx.normalizedRawError)) {
        return false;
      }
      return AUTH_ERROR_PATTERN.test(ctx.normalizedRawError);
    },
  },
  {
    category: "usage_limit",
    matches: (ctx) =>
      ctx.errorClass === "usage_limit" ||
      (ctx.errorCode !== null && USAGE_LIMIT_CODES.has(ctx.errorCode)) ||
      USAGE_LIMIT_PATTERN.test(ctx.normalizedRawError),
  },
  {
    category: "rejected",
    matches: (ctx) => rejectedReply(ctx) !== null,
  },
  {
    category: "network_unavailable",
    matches: (ctx) =>
      ctx.errorClass === "transport_error" ||
      (ctx.errorCode !== null && NETWORK_ERROR_CODES.has(ctx.errorCode)) ||
      NETWORK_ERROR_PATTERN.test(ctx.normalizedRawError),
  },
];

/**
 * Joins a name into a sentence. A Latin name (Codex) is set off from Chinese text by a space;
 * the generic "智能体" is not, so it never reads "智能体 出错了".
 */
function nameInSentence(name: string, before: string, after: string): string {
  const spaceBefore = before.length > 0 && /^[A-Za-z0-9]/.test(name) ? " " : "";
  const spaceAfter =
    after.length > 0 && /[A-Za-z0-9]$/.test(name) && !/^[，。、；：]/.test(after) ? " " : "";
  return `${before}${spaceBefore}${name}${spaceAfter}${after}`;
}

function formatResetAtLabel(
  resetAt: string | null | undefined,
  timestampFormat: TimestampFormat,
): string | null {
  if (!resetAt) return null;
  const parsed = Date.parse(resetAt);
  if (!Number.isFinite(parsed)) return null;
  const formatted = formatUpcomingTimestamp(resetAt, timestampFormat).trim();
  return formatted.length > 0 ? formatted : null;
}

const DEFAULT_FAILURE_TEXT = /^Provider turn failed\.?$/i;
const OWN_AUTH_FAILURE_TEXT = /^Claude 无法完成认证/;

/** Keeps the text the server wrote, minus computer paths; the expandable details are the only place it shows. */
function cleanDetail(raw: string): string | null {
  const scrubbed = scrubLocalPaths(raw).trim();
  return scrubbed.length > 0 ? scrubbed : null;
}

/** The exit status and the stderr lines the server put in the failure text of a Claude process exit. */
function describeProcessExit(raw: string): {
  readonly status: string | null;
  readonly output: string;
} {
  const [first = "", ...rest] = raw.split("\n");
  const code = /exited with code (\d+)/.exec(first)?.[1];
  const signal = /(?:terminated by|after) signal (SIG[A-Z0-9]+)/.exec(first)?.[1];
  return {
    status:
      code !== undefined ? `退出码 ${code}` : signal !== undefined ? `被信号 ${signal} 终止` : null,
    output: rest.join("\n").trim(),
  };
}

export function classifyProviderError(input: ClassifyProviderErrorInput): ClassifiedProviderError {
  if (input.relay) {
    // The raw error holds the endpoint's own reply and its address, so none of it is shown.
    return {
      category: "relay",
      variant: input.relay.reason === "rate_limited" ? "warning" : "error",
      message: RELAY_FAILURE_TEXT[input.relay.reason],
      description: null,
      rawDetail: null,
      action: {
        kind: "open_instance_settings",
        label: "去设置检查",
        instanceId: input.relay.instanceId,
      },
    };
  }
  const trimmedRaw = input.rawError?.trim() ?? "";
  const rawDetail = trimmedRaw.length > 0 ? cleanDetail(trimmedRaw) : null;
  const ctx: ClassificationRuleContext = {
    normalizedRawError: trimmedRaw,
    errorClass: input.errorClass ?? null,
    errorCode: input.errorCode ?? null,
    providerStatus: input.providerStatus ?? null,
  };
  const matched = PROVIDER_ERROR_CLASSIFICATION_RULES.find((rule) => rule.matches(ctx));
  const category: ClassifiedProviderErrorCategory = matched?.category ?? "other";

  switch (category) {
    case "not_installed":
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "这台电脑上没装", ""),
        description: null,
        rawDetail,
        action: { kind: "install_help", label: "查看安装方法" },
      };
    case "auth":
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "", "需要重新登录"),
        description:
          "登录已失效或被拒绝。点「去登录」重新登录后再发消息；如果用的是 API key，请检查账号里配置的密钥。",
        // Our own sign-in text repeats the sentence above, and older ones also carry paths and a command.
        rawDetail: OWN_AUTH_FAILURE_TEXT.test(trimmedRaw) ? null : rawDetail,
        action: { kind: "sign_in", label: "去登录" },
      };
    case "usage_limit": {
      const resetLabel = formatResetAtLabel(
        input.usageLimitResetAt,
        input.timestampFormat ?? "locale",
      );
      return {
        category,
        variant: "warning",
        message: resetLabel
          ? nameInSentence(input.agentName, "", `用量到上限了，${resetLabel} 恢复`)
          : nameInSentence(input.agentName, "", "用量到上限了"),
        description: null,
        rawDetail,
        action: input.alternativeAgent
          ? {
              kind: "switch_agent",
              label: `换用 ${input.alternativeAgent.displayName}`,
              targetInstanceId: input.alternativeAgent.instanceId,
            }
          : null,
      };
    }
    case "process_exited": {
      const exit = describeProcessExit(trimmedRaw);
      const output = exit.output.length > 0 ? cleanDetail(exit.output) : null;
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "", "进程意外退出了"),
        description: nameInSentence(
          input.agentName,
          "",
          `的进程在回答途中结束${exit.status === null ? "" : `（${exit.status}）`}，没有给出完整结果，不是网络问题。可以再试一次；反复出现请复制详情反馈。`,
        ),
        rawDetail: output === null ? null : `进程输出的最后几行：\n${output}`,
        action: { kind: "retry", label: "再试一次" },
      };
    }
    case "no_response":
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "", "长时间没有回应"),
        description: nameInSentence(
          input.agentName,
          "请求发出去后，",
          "很久都没有回复，已经停止等待。可能是网络或对方服务卡住了，可以再试一次。",
        ),
        rawDetail,
        action: { kind: "retry", label: "再试一次" },
      };
    case "network_unavailable": {
      const retryCount =
        typeof input.retryCount === "number" && input.retryCount > 0
          ? Math.trunc(input.retryCount)
          : null;
      return {
        category,
        variant: "error",
        message:
          retryCount !== null
            ? nameInSentence(input.agentName, "连不上", `，已重试 ${retryCount} 次`)
            : nameInSentence(input.agentName, "连不上", ""),
        description: "网络连接中断或不稳定，重试后仍然没有恢复。检查网络后再试一次。",
        rawDetail,
        action: { kind: "retry", label: "再试一次" },
      };
    }
    case "rejected": {
      const reply = rejectedReply(ctx);
      const reason = reply?.reason ? cleanDetail(reply.reason) : null;
      // Only a status whose cause is known gets advice; for any other the reply says what it says.
      const hint =
        reply?.code === "404"
          ? "请检查模型名和账号设置"
          : reply?.code === "400" || reply?.code === "413"
            ? "请求内容可能太长或对方接收不了，精简后再试"
            : null;
      const head =
        hint !== null
          ? `对方回复了 ${reply?.status}`
          : `对方拒绝了这次请求${reply?.status ? `（${reply.status}）` : ""}`;
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "", "的请求被拒绝了"),
        description: `${head}${reason === null ? "" : `，说：${reason}`}。这不是网络问题，原样重试不会有变化${hint === null ? "。" : `，${hint}。`}`,
        rawDetail,
        action: null,
      };
    }
    case "other": {
      const kind = [
        input.errorClass ? `错误类型：${input.errorClass}` : null,
        input.errorCode ? `错误码：${input.errorCode}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join("　");
      const diagnostics = [
        rawDetail === null || DEFAULT_FAILURE_TEXT.test(rawDetail) ? null : rawDetail,
        kind.length > 0 ? kind : null,
      ].filter((part): part is string => part !== null);
      return {
        category,
        variant: "error",
        message: nameInSentence(input.agentName, "", "出错了"),
        description:
          "出现了没有归类的内部错误，和登录、网络都无关。可以再试一次；反复出现请复制详情反馈，日志在 设置 → 诊断 里打开。",
        rawDetail: diagnostics.length > 0 ? diagnostics.join("\n\n") : null,
        action: { kind: "retry", label: "再试一次" },
      };
    }
  }
}
