import { EnvironmentId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { useEffect, useRef } from "react";
import { readPreparedConnection } from "../../state/session";
import { useConnectedEnvironmentIds } from "../../state/environments";

const decodeTicket = Schema.decodeUnknownSync(
  Schema.Struct({
    ticket: Schema.RedactedFromValue(Schema.String),
  }),
);

async function tunnelUrl(environmentId: string): Promise<string | null> {
  const connection = readPreparedConnection(EnvironmentId.make(environmentId));
  if (!connection) return null;
  try {
    const ticketEndpoint = new URL(connection.httpBaseUrl);
    ticketEndpoint.pathname = "/api/auth/websocket-ticket/rpc";
    ticketEndpoint.search = "";
    ticketEndpoint.hash = "";
    const response = await fetch(ticketEndpoint, {
      method: "POST",
      ...(connection.httpAuthorization
        ? { headers: { authorization: `Bearer ${connection.httpAuthorization.token}` } }
        : { credentials: "include" as const }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const ticket = Redacted.value(decodeTicket(await response.json()).ticket);
    const url = new URL(connection.httpBaseUrl);
    url.pathname = "/api/preview/tunnel";
    url.search = "";
    url.hash = "";
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("wsTicket", ticket);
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
