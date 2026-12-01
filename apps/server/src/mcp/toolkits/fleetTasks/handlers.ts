import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FleetTaskControl from "../../../ledger/FleetTaskControl.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FleetTasksToolkit } from "./tools.ts";

const handlers = {
  fleet_task_create: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const control = yield* FleetTaskControl.FleetTaskControl;
      return yield* control
        .create(input)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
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
