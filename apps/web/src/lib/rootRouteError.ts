import * as Schema from "effect/Schema";
import { HttpClientError } from "effect/http";

import { PrimaryEnvironmentRequestError } from "../environments/primary";

export interface RootRouteErrorCopy {
  readonly title: string;
  readonly description: string;
  /** False when the only thing to report is a connection that never answered; the report folds. */
  readonly reportOpen: boolean;
}

// A proxy in front of the server (the dev proxy, a tailnet or reverse proxy) answers these when the
// server behind it is down or not answering; the server itself never sends them.
const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

const GATEWAY_STATUSES = new Set([502, 503, 504]);

/**
 * Only a request that left and got no answer, or a gateway saying the server behind it is down, is
 * the computer being out of reach. A response the client could not decode (an old cached page
 * against a newer server), a request it could not build or a bad URL are faults to report.
 */
function isPrimaryEnvironmentUnreachable(error: unknown): boolean {
  if (!isPrimaryEnvironmentRequestError(error)) return false;
  const cause = error.cause;
  if (!HttpClientError.isHttpClientError(cause)) return false;
  if (cause.reason._tag === "TransportError") return true;
  return cause.response !== undefined && GATEWAY_STATUSES.has(cause.response.status);
}

/**
 * What the page says when the app could not load. A computer out of reach is not a fault to
 * report: it says so and offers a retry, with the report folded away.
 */
export function describeRootRouteError(error: unknown): RootRouteErrorCopy {
  if (isPrimaryEnvironmentUnreachable(error)) {
    return {
      title: "连不上这台电脑",
      description: "检查网络，或确认这台电脑上的服务还在运行，再重试。",
      reportOpen: false,
    };
  }
  return { title: "出了点问题。", description: errorMessage(error), reportOpen: true };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "发生了未预期的路由错误。";
}
