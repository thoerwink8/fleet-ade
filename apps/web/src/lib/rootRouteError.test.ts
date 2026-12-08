import { EnvironmentInternalError } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryEnvironmentRequestError } from "../environments/primary";
import { describeRootRouteError } from "./rootRouteError";

describe("describeRootRouteError", () => {
  it("says the computer is out of reach when the session request never got an answer", () => {
    const error = PrimaryEnvironmentRequestError.fromCause({
      operation: "fetch-session-state",
      cause: new TypeError("Failed to fetch"),
    });
    expect(describeRootRouteError(error)).toEqual({
      title: "连不上这台电脑",
      description: "检查网络，或确认这台电脑上的服务还在运行，再重试。",
      showReport: false,
    });
  });

  it("keeps the report for an error the server answered with", () => {
    const error = PrimaryEnvironmentRequestError.fromCause({
      operation: "fetch-session-state",
      cause: new EnvironmentInternalError({
        code: "internal_error",
        reason: "browser_session_issuance_failed",
        traceId: "trace-root-error",
      }),
    });
    expect(describeRootRouteError(error)).toEqual({
      title: "出了点问题。",
      description: "后台服务在 fetch-session-state 期间请求失败（HTTP 500）。",
      showReport: true,
    });
  });
});
