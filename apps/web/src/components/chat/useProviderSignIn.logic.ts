import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

export interface ProviderSignInTarget {
  readonly instanceId: ProviderInstanceId | undefined;
  readonly startsInAppLogin: boolean;
  readonly recheckStatus?: boolean;
}

/** A command runner resolves with a failed result instead of rejecting, so both shapes count. */
function refreshFailed(run: () => Promise<unknown>): Promise<boolean> {
  return run().then(
    (result) =>
      typeof result === "object" &&
      result !== null &&
      (result as { readonly _tag?: unknown })._tag === "Failure",
    () => true,
  );
}

/**
 * Starting a login on the server stops every running session of that account on its computer, so
 * it is only started while the account's own status still offers sign-in; otherwise settings opens.
 * When the status recheck fails that status is stale, so no login is started and settings just opens.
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
    if (await refreshFailed(() => input.refresh(instanceId))) {
      input.openSetup(instanceId);
      return;
    }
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
