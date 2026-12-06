import { EnvironmentId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import { issueRemoteWebSocketTicket } from "@t3tools/client-runtime/authorization";
import { useEffect, useRef } from "react";
import { readPreparedConnection } from "../../state/session";
import { useConnectedEnvironmentIds } from "../../state/environments";

async function tunnelUrl(environmentId: string): Promise<string | null> {
  const connection = readPreparedConnection(EnvironmentId.make(environmentId));
  // A cookie session belongs to this client's own server, which has no tunnel to open.
  if (!connection?.httpAuthorization) return null;
  try {
    const issued = await Effect.runPromise(
      issueRemoteWebSocketTicket({
        httpBaseUrl: connection.httpBaseUrl,
        bearerToken: connection.httpAuthorization.token,
        use: "rpc",
        timeoutMs: 15_000,
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const url = new URL(connection.httpBaseUrl);
    url.pathname = "/api/preview/tunnel";
    url.search = "";
    url.hash = "";
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("wsTicket", Redacted.value(issued.ticket));
    return url.toString();
  } catch {
    return null;
  }
}

export function PreviewTunnelCoordinator() {
  const connected = useConnectedEnvironmentIds();
  const previousConnected = useRef(connected);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes desktop sockets when their owning connection disappears
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (bridge) {
      for (const environmentId of previousConnected.current) {
        if (!connected.includes(environmentId)) {
          void bridge.closePreviewForwards(environmentId).catch(() => undefined);
        }
      }
    }
    previousConnected.current = connected;
  }, [connected]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop tunnel ticket requests
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge) return;
    return bridge.onPreviewTunnelAccess(({ requestId, environmentId }) => {
      void tunnelUrl(environmentId)
        .then((url) => bridge.resolvePreviewTunnelAccess(requestId, url))
        .catch(() => undefined);
    });
  }, []);
  return null;
}
