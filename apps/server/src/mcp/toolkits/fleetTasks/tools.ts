import {
  FleetTaskControlResult,
  FleetTaskCreateInput,
  FleetTaskCreateResult,
  FleetTaskRedispatchInput,
  FleetTaskStopInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as SqlClient from "effect/sql/SqlClient";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FleetClaims from "../../../ledger/FleetClaims.ts";
import * as CoordinatorTerm from "../../../ledger/coordinatorTerm.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as FleetTaskControl from "../../../ledger/FleetTaskControl.ts";

/** Registers one subtask under an existing parent task and dispatches its first attempt. */

const FleetTaskCreateTool = Tool.make("fleet_task_create", {
  description:
    "Registers one subtask under an existing parent task and dispatches its first attempt. " +
    "Call it once per subtask the coordinator splits out of its own work. `repo` and `issue` " +
    "name the parent task's repository and issue, `taskId` is the subtask's own id " +
    "(`[a-z0-9-]{1,40}`), `parentTaskId` is the parent task, `title` and `message` are the work " +
    "to do, and `modelSelection` overrides the model when the default is wrong. Calling it again " +
    "with the same key and the same message returns the stored result and writes nothing; the " +
    "same key with a different message is refused and writes nothing.",
  parameters: FleetTaskCreateInput,
  success: FleetTaskCreateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    SqlClient.SqlClient,
    FleetClaims.FleetClaims,
    CoordinatorTerm.CoordinatorTerm,
    ServerEnvironment.ServerEnvironmentIdentity,
    ThreadManagementService.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Title, "Create fleet subtask")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

/** Cancels one subtask; a repeat with the same expectedAttempt answers `already`. */

const controlDependencies = [
  SqlClient.SqlClient,
  FleetClaims.FleetClaims,
  CoordinatorTerm.CoordinatorTerm,
  ServerEnvironment.ServerEnvironmentIdentity,
  ThreadManagementService.ThreadManagementService,
  FleetTaskControl.FleetTaskControl,
  McpInvocationContext.McpInvocationContext,
];

const FleetTaskStopTool = Tool.make("fleet_task_stop", {
  description:
    "Cancels one subtask of the parent task's fleet, so the machine holding it stops the work. " +
    "Call it when the subtask's work should not finish. `repo`, `issue` and `taskId` name the " +
    "subtask, and `expectedAttempt` is the attempt the caller saw: it is a compare-and-set guard, " +
    "so a stale call never touches a newer attempt. Calling it again with the same " +
    "`expectedAttempt` after it took effect returns `already` with the current claim and writes " +
    "nothing. If the work should run after all, call fleet_task_redispatch.",
  parameters: FleetTaskStopInput,
  success: FleetTaskControlResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: controlDependencies,
})
  .annotate(Tool.Title, "Stop fleet subtask")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

/** Hands a stopped, failed or interrupted subtask to a machine again. */

const FleetTaskRedispatchTool = Tool.make("fleet_task_redispatch", {
  description:
    "Hands a stopped, failed, interrupted or lease-less subtask to a machine again; it is the " +
    "reverse of fleet_task_stop and the way past refused work. `repo`, `issue` and `taskId` " +
    "name the subtask, and `expectedAttempt` is the attempt the caller saw: it is a compare-and-set " +
    "guard, so a stale call never touches a newer attempt. Calling it again with the same " +
    "`expectedAttempt` after it took effect returns `already` with the current claim and writes " +
    "nothing. A running subtask with a live lease is refused as still-running; a completed one is " +
    "refused as completed; nothing writes either way.",
  parameters: FleetTaskRedispatchInput,
  success: FleetTaskControlResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: controlDependencies,
})
  .annotate(Tool.Title, "Redispatch fleet subtask")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const FleetTasksToolkit = Toolkit.make(
  FleetTaskCreateTool,
  FleetTaskStopTool,
  FleetTaskRedispatchTool,
);
