import { isPairingSubmitTransportFailure } from "../environments/primary";

export interface RootRouteErrorCopy {
  readonly title: string;
  readonly description: string;
  /** False when the page has nothing to report but a connection that never answered. */
  readonly showReport: boolean;
}

/**
 * What the page says when the app could not load. A request that never got an answer is the
 * computer being out of reach, not a fault to report: it says so and offers a retry.
 */
export function describeRootRouteError(error: unknown): RootRouteErrorCopy {
  if (isPairingSubmitTransportFailure(error)) {
    return {
      title: "连不上这台电脑",
      description: "检查网络，或确认这台电脑上的服务还在运行，再重试。",
      showReport: false,
    };
  }
  return { title: "出了点问题。", description: errorMessage(error), showReport: true };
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
