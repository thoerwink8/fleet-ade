import type { EnvironmentId, FleetBoardEnsureResult } from "@t3tools/contracts";
import { MonitorOffIcon, PlugZapIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { usePreparedConnection } from "~/state/session";
import {
  ensureFleetBoard,
  mintFleetBoardTicket,
  renewFleetBoardTicket,
  type FleetBoardConnection,
} from "~/state/fleetBoard";

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  fleetBoardMessageTargetOrigin,
  fleetBoardRenewalDelayMs,
  fleetBoardThemeMessage,
  fleetBoardThemedSrc,
  resolveFleetBoardEmbed,
  type FleetBoardAppearance,
  type FleetBoardEmbedTicket,
} from "./FleetBoardEmbed.logic";

type EmbedState =
  | { readonly kind: "connecting" }
  | { readonly kind: "ready"; readonly src: string; readonly ticket: FleetBoardEmbedTicket | null }
  | {
      readonly kind: "unavailable";
      readonly status: Exclude<FleetBoardEnsureResult["status"], "running">;
      readonly detail: string | null;
    }
  | { readonly kind: "unreachable"; readonly message: string | null };

const UNAVAILABLE_TITLES: Record<
  Exclude<FleetBoardEnsureResult["status"], "running">,
  { readonly title: string; readonly icon: ReactNode }
> = {
  "not-installed": {
    title: "看板没装",
    icon: <MonitorOffIcon aria-hidden />,
  },
  "port-taken": {
    title: "看板端口被占用",
    icon: <PlugZapIcon aria-hidden />,
  },
  failed: {
    title: "看板没起来",
    icon: <TriangleAlertIcon aria-hidden />,
  },
};

function FleetBoardStatePage({
  icon,
  title,
  detail,
  onRetry,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly detail: string | null;
  readonly onRetry: () => void;
}) {
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
      <Empty size="compact-prose">
        <EmptyHeader>
          <EmptyMedia variant="icon">{icon}</EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          {detail !== null ? <EmptyDescription>{detail}</EmptyDescription> : null}
        </EmptyHeader>
        <Button variant="secondary" size="sm" onClick={onRetry}>
          重试
        </Button>
      </Empty>
    </div>
  );
}

function postAppearance(
  iframe: HTMLIFrameElement | null,
  src: string,
  appearance: FleetBoardAppearance,
) {
  iframe?.contentWindow?.postMessage(
    fleetBoardThemeMessage(appearance),
    fleetBoardMessageTargetOrigin(src, window.location.origin),
  );
}

async function loadEmbed(
  connection: FleetBoardConnection,
): Promise<Exclude<EmbedState, { readonly kind: "connecting" }>> {
  const ensured = await ensureFleetBoard(connection);
  if ("_tag" in ensured) {
    return { kind: "unreachable", message: null };
  }
  const connectionInput = {
    httpBaseUrl: connection.httpBaseUrl,
    appOrigin: window.location.origin,
    authorization: connection.authorization,
  };
  const withoutTicket = resolveFleetBoardEmbed(ensured, connectionInput);
  if (withoutTicket.kind === "unavailable") {
    return {
      kind: "unavailable",
      status: withoutTicket.status,
      detail: withoutTicket.detail,
    };
  }
  if (withoutTicket.kind === "ready") {
    return { kind: "ready", src: withoutTicket.src, ticket: null };
  }
  const minted = await mintFleetBoardTicket(connection);
  if ("_tag" in minted) {
    return { kind: "unreachable", message: null };
  }
  const withTicket = resolveFleetBoardEmbed(ensured, { ...connectionInput, ticket: minted });
  if (withTicket.kind !== "ready") return { kind: "unreachable", message: null };
  return { kind: "ready", src: withTicket.src, ticket: minted };
}

export function FleetBoardEmbed({
  environmentId,
  machinePicker,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly machinePicker?: ReactNode;
}) {
  const prepared = usePreparedConnection(environmentId);
  const [state, setState] = useState<EmbedState>({ kind: "connecting" });
  const [attempt, setAttempt] = useState(0);

  const httpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const authToken =
    prepared._tag === "Some" ? (prepared.value.httpAuthorization?.token ?? null) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads and launches the board on the server: a network request lifecycle, not derivable state
  useEffect(() => {
    if (httpBaseUrl === null) return;
    let cancelled = false;
    void loadEmbed({ httpBaseUrl, authorization: authToken }).then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A manual retry must launch a fresh ensure even when the connection is unchanged.
  }, [httpBaseUrl, authToken, attempt]);

  const renewTicket = useStableCallback(
    async (
      token: string,
    ): Promise<
      | { readonly outcome: "renewed"; readonly expiresAtEpochMs: number }
      | { readonly outcome: "temporary" }
      | { readonly outcome: "dead" }
    > => {
      if (httpBaseUrl === null || authToken === null) return { outcome: "dead" };
      const renewed = await renewFleetBoardTicket(
        {
          httpBaseUrl,
          authorization: authToken,
        },
        token,
      );
      if ("_tag" in renewed) {
        // 401 and 403 mean the server declared the ticket dead: past its lifetime,
        // revoked with the session, or renewed away. Anything else can heal.
        return renewed._tag === "http" && (renewed.status === 401 || renewed.status === 403)
          ? { outcome: "dead" }
          : { outcome: "temporary" };
      }
      return { outcome: "renewed", expiresAtEpochMs: renewed.expiresAtEpochMs };
    },
  );

  const ticketToken = state.kind === "ready" ? (state.ticket?.token ?? null) : null;
  const ticketExpiresAt = state.kind === "ready" ? (state.ticket?.expiresAtEpochMs ?? null) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the iframe's ticket expires on a wall-clock timer; extending its acceptance is synchronization with the server clock, not derived state
  useEffect(() => {
    if (ticketToken === null || ticketExpiresAt === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const renew = async () => {
      if (cancelled) return;
      // Sleep, suspension, or a backgrounded tab can push now past expiry: renewal
      // of a dead ticket is a guaranteed 401, so go straight back to ensure and mint.
      if (Date.now() >= ticketExpiresAt) {
        setAttempt((count) => count + 1);
        return;
      }
      const result = await renewTicket(ticketToken);
      if (cancelled) return;
      if (result.outcome === "renewed") {
        // Only the expiry bookkeeping advances: src never changes, so the iframe
        // element, its document, and the board's view state all survive renewal.
        setState((current) =>
          current.kind === "ready"
            ? {
                kind: "ready",
                src: current.src,
                ticket: { token: ticketToken, expiresAtEpochMs: result.expiresAtEpochMs },
              }
            : current,
        );
        return;
      }
      if (result.outcome === "dead") {
        // The ticket cannot be renewed anymore. A live board with a dead ticket is
        // worse than a brief reload, so mint a fresh one through the usual path.
        setAttempt((count) => count + 1);
        return;
      }
      // Network and server hiccups heal; retry while the ticket still has time left.
      timer = setTimeout(renew, 30_000);
    };
    timer = setTimeout(
      renew,
      fleetBoardRenewalDelayMs({ expiresAtEpochMs: ticketExpiresAt, nowEpochMs: Date.now() }),
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ticketToken, ticketExpiresAt, renewTicket]);

  const retry = useStableCallback(() => setAttempt((count) => count + 1));

  // The board follows the app's appearance instead of keeping its own switch. The first
  // paint takes it from the URL; later changes are posted so the iframe never reloads.
  const appearance = useRenderedAppearance();
  const [initialAppearance] = useState(appearance);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const readySrc = state.kind === "ready" ? state.src : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the app's appearance into the embedded document, which owns no state of its own
  useEffect(() => {
    if (readySrc !== null) postAppearance(iframeRef.current, readySrc, appearance);
  }, [appearance, readySrc]);

  if (state.kind === "ready") {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {machinePicker !== undefined ? (
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-5 py-2 text-xs text-muted-foreground">
            {machinePicker}
          </div>
        ) : null}
        {/* The board is the environment's own trusted UI; its relative API and localStorage need a real origin. */}
        {/* oxlint-disable-next-line react/iframe-missing-sandbox -- Sandboxing this first-party board would disable its API origin and stored view settings. */}
        <iframe
          key={state.src}
          ref={iframeRef}
          src={fleetBoardThemedSrc(state.src, initialAppearance)}
          onLoad={(event) => postAppearance(event.currentTarget, state.src, appearance)}
          title="机群看板"
          className="min-h-0 w-full min-w-0 flex-1 border-0"
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {machinePicker !== undefined ? (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-5 py-2 text-xs text-muted-foreground">
          {machinePicker}
        </div>
      ) : null}
      {state.kind === "connecting" ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
          <Spinner size="md" aria-hidden="true" />
          <span role="status">正在打开看板</span>
        </div>
      ) : state.kind === "unavailable" ? (
        <FleetBoardStatePage
          icon={UNAVAILABLE_TITLES[state.status].icon}
          title={UNAVAILABLE_TITLES[state.status].title}
          detail={state.detail}
          onRetry={retry}
        />
      ) : (
        <FleetBoardStatePage
          icon={<PlugZapIcon aria-hidden />}
          title="连不上这台电脑"
          detail="电脑不在线或没登录时打不开它的看板，连上后重试"
          onRetry={retry}
        />
      )}
    </div>
  );
}
