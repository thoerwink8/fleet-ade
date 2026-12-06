import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { runProviderSignIn, type ProviderSignInTarget } from "./useProviderSignIn.logic";

/** The one "去登录" action in the chat view: recheck the status, start a login only if still offered, open settings. */
export function useProviderSignIn(input: {
  readonly environmentId: EnvironmentId;
  readonly onOpenProviderSetup: (instanceId?: ProviderInstanceId) => void;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const { environmentId, onOpenProviderSetup, providers } = input;
  const startProviderAuth = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
    reportDefect: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "刷新智能体状态",
    reportFailure: false,
  });
  const currentProvider = useStableCallback((instanceId: ProviderInstanceId) =>
    providers.find((provider) => provider.instanceId === instanceId),
  );
  return useStableCallback((target: ProviderSignInTarget) =>
    runProviderSignIn({
      target,
      refresh: (instanceId) => refreshProviders({ environmentId, input: { instanceId } }),
      startLogin: (instanceId) => startProviderAuth({ environmentId, input: { instanceId } }),
      openSetup: onOpenProviderSetup,
      currentProvider,
    }),
  );
}
