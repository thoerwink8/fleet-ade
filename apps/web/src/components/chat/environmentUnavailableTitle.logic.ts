/**
 * The composer banner names a lost connection with the sidebar's state word, 已断线 (see
 * `resolveSidebarOfflineBanner`), so the two places never describe one state two ways.
 */
export const ENVIRONMENT_UNAVAILABLE_BANNER_PREFIX = "environment-unavailable:";

export function environmentUnavailableTitle(input: {
  readonly label: string;
  readonly reconnecting: boolean;
}): string {
  return input.reconnecting ? `${input.label} 已断线，正在重新连接` : `${input.label} 已断线`;
}
