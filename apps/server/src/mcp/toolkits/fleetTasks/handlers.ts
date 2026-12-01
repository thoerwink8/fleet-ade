import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FleetClaims from "../../../ledger/FleetClaims.ts";
import * as FleetTasks from "../../../ledger/FleetTasks.ts";
import * as FleetTaskControl from "../../../ledger/FleetTaskControl.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FleetTasksToolkit } from "./tools.ts";

const handlers = {
  fleet_task_create: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const claims = yield* FleetClaims.FleetClaims;
      const fleetId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
      return yield* FleetTasks.create(sql, claims.requireCoordinator, fleetId, input).pipe(
        Effect.mapError((error) => {
          const message =
            "message" in error && typeof error.message === "string"
              ? error.message
              : "Fleet task creation failed.";
          return new OrchestratorMcpFailure({ code: "orchestration_error", message });
        }),
      );
    }),
  ),
  fleet_task_stop: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const control = yield* FleetTaskControl.FleetTaskControl;
      return yield* control
        .stop(input)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
    }),
  ),
  fleet_task_redispatch: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const control = yield* FleetTaskControl.FleetTaskControl;
      return yield* control
        .redispatch(input)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof FleetTasksToolkit.tools>;

export const layer = McpToolAccess.toLayer(FleetTasksToolkit, handlers);
