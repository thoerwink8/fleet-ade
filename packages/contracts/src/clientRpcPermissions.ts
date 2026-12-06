import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthUiCaptureScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.windowControlScreenshot]: AuthUiCaptureScope,
  [WS_METHODS.windowControlSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.windowControlConsent]: AuthOrchestrationReadScope,
  [WS_METHODS.windowControlRespond]: AuthOrchestrationReadScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  [WS_METHODS.fleetSummarySubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.fleetCoordinatorSubscribe]: AuthOrchestrationReadScope,
  // Moves the coordinator and seals its session here, as stopping a thread does.
  [WS_METHODS.fleetCoordinatorHandover]: AuthOrchestrationOperateScope,
  [WS_METHODS.fleetCoordinatorTakeover]: AuthOrchestrationOperateScope,
  // Cancels or reassigns work on fleet machines, as the coordinator handover moves it.
  [WS_METHODS.fleetTaskStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.fleetTaskRedispatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  [WS_METHODS.serverPreviewStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  // Probing the network line opens outbound connections, as the OTLP check does.
  [WS_METHODS.serverNetwork]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The name shows on every device that connects here, so only those who can change settings may.
  [WS_METHODS.serverSetEnvironmentName]: AuthSettingsWriteScope,
  // Sends the instance's stored key to the address under test, so only those who can add the instance may.
  [WS_METHODS.serverTestCodexRelay]: AuthProvidersManageScope,
  [WS_METHODS.serverListCodexConfigProviders]: AuthProvidersManageScope,
  [WS_METHODS.serverImportCodexConfigProvider]: AuthProvidersManageScope,
  [WS_METHODS.serverTestClaudeRelay]: AuthProvidersManageScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveProject]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUndoDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.markChildDriftFalsePositive]: AuthOrchestrationOperateScope,
  // Tidy can spend the configured model and writes the speech row.
  [ORCHESTRATION_V2_WS_METHODS.commandTidySpeech]: AuthOrchestrationOperateScope,
  // Refresh spends the configured model on demand, as tidy does.
  [ORCHESTRATION_V2_WS_METHODS.refreshChildSummary]: AuthOrchestrationOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

/**
 * Orchestration commands inside `orchestration.dispatchCommand` that need more than the
 * method's scope, keyed by their `type` string. The key alone decides execution, so no
 * schema decode is needed here: the server re-decodes and rejects malformed commands.
 */
const CLIENT_GUARDED_COMMAND_SCOPES = {
  "bot.pause": AuthOrchestrationOperateScope,
  "bot.resume": AuthOrchestrationOperateScope,
  "bot.switch-thread": AuthOrchestrationOperateScope,
  "bot.rotate-session": AuthOrchestrationOperateScope,
  // Approving lets a bot repeat what it was stopped from: a delete or a spend.
  "bot.held-action.resolve": AuthOrchestrationOperateScope,
  // Bringing a deleted thread back, or deleting it for good, changes what the server keeps.
  "thread.restore": AuthOrchestrationOperateScope,
  "thread.purge": AuthOrchestrationOperateScope,
} as const;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  if (method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand && input !== undefined) {
    // Guarded command types key CLIENT_GUARDED_COMMAND_SCOPES by their `type` string,
    // which decides execution. Anything unlisted or malformed falls through to the
    // method scope; the server rejects malformed commands after decoding.
    const commandType =
      typeof input === "object" && input !== null && "type" in input ? input.type : undefined;
    if (
      typeof commandType === "string" &&
      Object.hasOwn(CLIENT_GUARDED_COMMAND_SCOPES, commandType)
    ) {
      return [
        CLIENT_GUARDED_COMMAND_SCOPES[commandType as keyof typeof CLIENT_GUARDED_COMMAND_SCOPES],
      ];
    }
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
