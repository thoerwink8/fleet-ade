import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * The one sign-in action behind every "去登录" in the chat view. Claude's login is started on the
 * server and its terminal is then shown in agent settings, so nobody has to type a command; other
 * agents sign in from the settings page itself. A rejection (401) can come from a status that
 * still says signed in, so the status is checked again before settings opens.
 */
export function useProviderSignIn(input: {
  readonly environmentId: EnvironmentId;
  readonly onOpenProviderSetup: (instanceId?: ProviderInstanceId) => void;
}) {
  const { environmentId, onOpenProviderSetup } = input;
  const startProviderAuth = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
    reportDefect: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "刷新智能体状态",
    reportFailure: false,
  });
  return useStableCallback(
    async (target: {
      readonly instanceId: ProviderInstanceId | undefined;
      readonly startsInAppLogin: boolean;
      readonly recheckStatus?: boolean;
    }) => {
      const { instanceId } = target;
      if (instanceId !== undefined && target.recheckStatus === true) {
        await refreshProviders({ environmentId, input: { instanceId } }).catch(() => undefined);
      }
      if (instanceId !== undefined && target.startsInAppLogin) {
        await startProviderAuth({ environmentId, input: { instanceId } }).catch(() => undefined);
      }
      onOpenProviderSetup(instanceId);
    },
  );
}
