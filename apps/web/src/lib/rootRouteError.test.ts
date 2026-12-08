import { EnvironmentInternalError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryEnvironmentRequestError } from "../environments/primary";
import { describeRootRouteError } from "./rootRouteError";

const request = HttpClientRequest.get("http://127.0.0.1:3773/api/auth/session");
const sessionFailure = (cause: unknown) =>
  PrimaryEnvironmentRequestError.fromCause({ operation: "fetch-session-state", cause });
const statusFailure = (status: number) =>
  sessionFailure(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request,
        response: HttpClientResponse.fromWeb(request, new Response(null, { status })),
      }),
    }),
  );

const unreachable = {
  title: "连不上这台电脑",
  description: "检查网络，或确认这台电脑上的服务还在运行，再重试。",
  reportOpen: false,
};

describe("describeRootRouteError", () => {
  it("says the computer is out of reach when the request left and got no answer", () => {
    const error = sessionFailure(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          cause: new TypeError("Failed to fetch"),
        }),
      }),
    );
    expect(describeRootRouteError(error)).toEqual(unreachable);
  });

  it("says the computer is out of reach when a gateway reports the server behind it down", () => {
    expect(describeRootRouteError(statusFailure(502))).toEqual(unreachable);
  });

  it("reports a response the client could not decode, such as an old page on a newer server", () => {
    const error = sessionFailure(
      new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: "unexpected session" })),
    );
    expect(describeRootRouteError(error)).toMatchObject({
      title: "出了点问题。",
      reportOpen: true,
    });
  });

  it("reports a request that never left: a bad URL is not the computer being down", () => {
    const error = sessionFailure(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.InvalidUrlError({
          request,
          cause: new TypeError("Invalid URL"),
        }),
      }),
    );
    expect(describeRootRouteError(error)).toMatchObject({
      title: "出了点问题。",
      reportOpen: true,
    });
  });

  it("keeps the report open for an error the server answered with", () => {
    const error = sessionFailure(
      new EnvironmentInternalError({
        code: "internal_error",
        reason: "browser_session_issuance_failed",
        traceId: "trace-root-error",
      }),
    );
    expect(describeRootRouteError(error)).toEqual({
      title: "出了点问题。",
      description: "后台服务在 fetch-session-state 期间请求失败（HTTP 500）。",
      reportOpen: true,
    });
    expect(describeRootRouteError(statusFailure(500))).toMatchObject({ reportOpen: true });
  });
});
