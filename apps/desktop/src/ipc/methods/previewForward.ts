import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { PreviewPortForward, previewRequestId } from "../PreviewPortForward.ts";

class PreviewForwardError extends Schema.TaggedError<PreviewForwardError>()("PreviewForwardError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export const installPreviewForward = Effect.fn("desktop.ipc.preview.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const windows = yield* ElectronWindow.ElectronWindow;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  const pending = new Map<string, Deferred.Deferred<string | null>>();
  const requestAccess = Effect.fn("desktop.preview.requestAccess")(function* (
    environmentId: string,
  ) {
    const window = yield* windows.currentMainOrFirst;
    if (window._tag === "None" || window.value.isDestroyed()) return null;
    const requestId = previewRequestId();
    const answer = yield* Deferred.make<string | null>();
    pending.set(requestId, answer);
    window.value.webContents.send(IpcChannels.PREVIEW_TUNNEL_ACCESS_CHANNEL, {
      requestId,
      environmentId,
    });
    return yield* Deferred.await(answer).pipe(
      Effect.timeoutOption("15 seconds"),
      Effect.map((result) => (result._tag === "None" ? null : result.value)),
      Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
    );
  });
  const forwarding = new PreviewPortForward({
    platform,
    userId,
    requestAccess: (environmentId) => runPromise(requestAccess(environmentId)),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => forwarding.close()));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.FORWARD_PREVIEW_PORT_CHANNEL,
      result: Schema.Number,
      payload: Schema.Struct({
        environmentId: Schema.String,
        port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      }),
      handler: ({ environmentId, port }) =>
        Effect.tryPromise({
          try: () => forwarding.forward(environmentId, port),
          catch: (cause) =>
            new PreviewForwardError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.CLOSE_PREVIEW_FORWARDS_CHANNEL,
      payload: Schema.String,
      result: Schema.Void,
      handler: (environmentId) => Effect.sync(() => forwarding.closeEnvironment(environmentId)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.PREVIEW_TUNNEL_RESOLVE_CHANNEL,
      payload: Schema.Struct({ requestId: Schema.String, url: Schema.NullOr(Schema.String) }),
      result: Schema.Void,
      handler: ({ requestId, url }) => {
        const answer = pending.get(requestId);
        return answer ? Deferred.succeed(answer, url).pipe(Effect.asVoid) : Effect.void;
      },
    }),
  );
});
