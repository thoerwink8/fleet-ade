import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

export interface ProviderSignInTarget {
  readonly instanceId: ProviderInstanceId | undefined;
  readonly startsInAppLogin: boolean;
  readonly recheckStatus?: boolean;
}

/**
 * Starting a login on the server stops every running session of that account on its computer, so
 * it is only started while the account's own status still offers sign-in; otherwise settings opens.
 */
export async function runProviderSignIn(input: {
  readonly target: ProviderSignInTarget;
  readonly refresh: (instanceId: ProviderInstanceId) => Promise<unknown>;
  readonly startLogin: (instanceId: ProviderInstanceId) => Promise<unknown>;
  readonly openSetup: (instanceId?: ProviderInstanceId) => void;
  /** Read after the refresh, so it sees the status the server just reported. */
  readonly currentProvider: (instanceId: ProviderInstanceId) => ServerProvider | undefined;
}): Promise<void> {
  const { instanceId } = input.target;
  if (instanceId !== undefined && input.target.recheckStatus === true) {
    await input.refresh(instanceId).catch(() => undefined);
  }
  if (
    instanceId !== undefined &&
    input.target.startsInAppLogin &&
    input.currentProvider(instanceId)?.setup?.canAuthenticate === true
  ) {
    await input.startLogin(instanceId).catch(() => undefined);
  }
  input.openSetup(instanceId);
}
