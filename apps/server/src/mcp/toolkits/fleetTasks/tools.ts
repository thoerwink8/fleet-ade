import {
  FleetTaskCreateInput,
  FleetTaskCreateResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as SqlClient from "effect/sql/SqlClient";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FleetClaims from "../../../ledger/FleetClaims.ts";
import * as CoordinatorTerm from "../../../ledger/coordinatorTerm.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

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

export const FleetTasksToolkit = Toolkit.make(FleetTaskCreateTool);
