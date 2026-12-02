import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";

export interface DispatchedSession {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly branch: string;
  readonly worktreePath: string;
  readonly modelSelection: ModelSelection;
  readonly text: string;
}

/**
 * What opening a session does. The live one dispatches `thread.create` then one
 * `message.dispatch` carrying the issue body. Tests replace it and count calls.
 */
interface SessionOpenerShape {
  readonly open: (
    session: DispatchedSession,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
}

export class SessionOpener extends Context.Service<SessionOpener, SessionOpenerShape>()(
  "t3/pipeline/sessionOpening/SessionOpener",
) {}

const matchesRepository = (
  owner: string | undefined,
  name: string | undefined,
  expectedOwner: string,
  expectedName: string,
): boolean =>
  owner?.toLowerCase() === expectedOwner.toLowerCase() &&
  name?.toLowerCase() === expectedName.toLowerCase();

export const projectForRepository = Effect.fn("DispatchSession.projectForRepository")(function* (
  projects: ProjectService.ProjectService["Service"],
  owner: string,
  name: string,
) {
  let cursor = 0;
  for (;;) {
    const page = yield* projects.listPage({ cursor, limit: 50 });
    const match = page.projects.find(
      (project) =>
        project.repositoryIdentity !== null &&
        project.repositoryIdentity !== undefined &&
        matchesRepository(
          project.repositoryIdentity.owner,
          project.repositoryIdentity.name,
          owner,
          name,
        ),
    );
    if (match !== undefined) return match;
    if (page.nextCursor === null) return undefined;
    cursor = page.nextCursor;
  }
});

export const liveOpener = Layer.effect(
  SessionOpener,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const open = Effect.fn("DispatchSession.open")(function* (session: DispatchedSession) {
      const create: OrchestrationV2Command = {
        type: "thread.create",
        commandId: CommandId.make(`pipeline:create:${session.threadId}`),
        threadId: session.threadId,
        projectId: session.projectId,
        title: session.branch,
        modelSelection: session.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: session.branch,
        worktreePath: session.worktreePath,
        createdBy: "system",
        creationSource: "server",
      };
      yield* orchestrator.dispatch(create);
      const message: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId: CommandId.make(`pipeline:message:${session.threadId}`),
        threadId: session.threadId,
        messageId: MessageId.make(`pipeline:message:${session.threadId}`),
        text: session.text,
        attachments: [],
        modelSelection: session.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      };
      yield* orchestrator.dispatch(message);
    });
    return SessionOpener.of({ open });
  }),
);
