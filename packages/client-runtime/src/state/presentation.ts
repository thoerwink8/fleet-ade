// @effect-diagnostics globalTimers:off globalDate:off - The disconnect grace window is a render-side atom timer, outside an Effect runtime.
import {
  resolveEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import {
  connectionCatalogDisplayUrl,
  presentConnectionState,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  type EnvironmentServerConfig,
} from "../connection/presentation.ts";
import {
  INITIAL_ENVIRONMENT_REACHABILITY,
  isEnvironmentConnected,
  resolveEnvironmentReachability,
  type EnvironmentReachability,
} from "../connection/reachability.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

function sameConnection(
  left: EnvironmentConnectionPresentation,
  right: EnvironmentConnectionPresentation,
): boolean {
  return left.phase === right.phase && left.error === right.error && left.traceId === right.traceId;
}

function withoutProviders(
  config: ServerConfig | null,
  previous: EnvironmentServerConfig | null,
): EnvironmentServerConfig | null {
  if (config === null) {
    return null;
  }
  const { providers: _providers, ...next } = config;
  if (previous === null) {
    return next;
  }
  const keys = Object.keys(next) as Array<keyof EnvironmentServerConfig>;
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => key in previous && previous[key] === next[key])
    ? previous
    : next;
}

// The server names itself and every device shows that name; the saved label is only the name it
// had when the device last saved it. A relabelled entry is cached so an unchanged name keeps its identity.
const relabelledEntries = new WeakMap<
  EnvironmentPresentation["entry"],
  Map<string, EnvironmentPresentation["entry"]>
>();

function withServerLabel(
  entry: EnvironmentPresentation["entry"],
  serverConfig: EnvironmentServerConfig | null,
): EnvironmentPresentation["entry"] {
  const label = serverConfig?.environment.label;
  if (label === undefined || label === entry.target.label) {
    return entry;
  }
  const byLabel = relabelledEntries.get(entry) ?? new Map();
  relabelledEntries.set(entry, byLabel);
  const cached = byLabel.get(label);
  if (cached !== undefined) {
    return cached;
  }
  const relabelled = {
    ...entry,
    target: Object.assign(Object.create(Object.getPrototypeOf(entry.target)), entry.target, {
      label,
    }),
  };
  byLabel.set(label, relabelled);
  return relabelled;
}

export interface EnvironmentPresentationWithProviders extends Omit<
  EnvironmentPresentation,
  "serverConfig"
> {
  readonly serverConfig: ServerConfig | null;
}

export function createEnvironmentPresentationAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const presentationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const savedEntry = get(input.catalogValueAtom).entries.get(environmentId);
      if (savedEntry === undefined) {
        return null;
      }
      const state = AsyncResult.getOrElse(
        get(input.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const previous = Option.getOrNull(get.self<EnvironmentPresentation | null>());
      const serverConfig = withoutProviders(
        get(input.serverConfigValueAtom(environmentId)),
        previous?.serverConfig ?? null,
      );
      const entry = withServerLabel(savedEntry, serverConfig);
      // The supervisor never publishes this placeholder; an enabled one starts out connecting.
      const connection: EnvironmentConnectionPresentation =
        entry.unsupportedReason !== undefined
          ? { phase: "unsupported", error: entry.unsupportedReason, traceId: null }
          : state === AVAILABLE_CONNECTION_STATE && entry.enabled
            ? { phase: "connecting", error: null, traceId: null }
            : presentConnectionState(state);
      const next = {
        entry,
        connection:
          previous !== null && sameConnection(previous.connection, connection)
            ? previous.connection
            : connection,
        serverConfig,
      } satisfies EnvironmentPresentation;
      return previous !== null &&
        previous.entry === next.entry &&
        previous.connection === next.connection &&
        previous.serverConfig === next.serverConfig
        ? previous
        : next;
    }).pipe(Atom.withLabel(`environment-presentation:${environmentId}`)),
  );

  let previous: ReadonlyMap<EnvironmentId, EnvironmentPresentation> = new Map();
  const presentationsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentPresentation>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation !== null) {
        next.set(environmentId, presentation);
      }
    }
    if (mapsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return previous;
  }).pipe(Atom.withLabel("environment-presentations"));

  // Enabled environments only, like the full server-configs map, but without providers, so
  // capability checks on every sidebar row and markdown link skip provider status pushes.
  const serverConfigsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const serverConfig = get(presentationAtom(environmentId))?.serverConfig;
      if (serverConfig != null) {
        next.set(environmentId, serverConfig);
      }
    }
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentServerConfig>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-server-configs-without-providers"));

  const providersByEnvironmentAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const providers = get(input.serverConfigValueAtom(environmentId))?.providers;
      if (providers !== undefined) {
        next.set(environmentId, providers);
      }
    }
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-providers"));

  // Enabled environments only, like serverConfigsAtom: a disabled connection keeps its cached
  // config, and its accounts would otherwise count in usage limits. Usage limits ride on provider
  // statuses, so these surfaces rebuild on every push by design.
  const presentationsWithProvidersAtom = Atom.make((get) => {
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>(),
    );
    const next = new Map<EnvironmentId, EnvironmentPresentationWithProviders>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation === null) continue;
      const serverConfig = get(input.serverConfigValueAtom(environmentId));
      const prior = previous?.get(environmentId);
      next.set(
        environmentId,
        prior !== undefined &&
          prior.entry === presentation.entry &&
          prior.connection === presentation.connection &&
          prior.serverConfig === serverConfig
          ? prior
          : { ...presentation, serverConfig },
      );
    }
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-presentations-with-providers"));

  return {
    presentationAtom,
    presentationsAtom,
    serverConfigsAtom,
    providersByEnvironmentAtom,
    presentationsWithProvidersAtom,
  };
}

export interface EnvironmentConnectionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayUrl: string;
  readonly isEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
}

function projectEnvironmentConnectionSummary(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation,
): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: environment.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(environment.entry) ?? "",
    isEnabled: environment.entry.enabled,
    connectionState: environment.connection.phase,
    connectionError: environment.connection.error,
    connectionErrorTraceId: environment.connection.traceId,
  };
}

export function createEnvironmentSummaryAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
  readonly now?: () => number;
}) {
  const environmentIdsAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries.keys()];
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const identitiesAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries.keys()].map((environmentId) => ({
      environmentId,
      label: get(input.presentationAtom(environmentId))?.entry.target.label ?? "",
    }));
    const previous = Option.getOrNull(
      get.self<ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>>(),
    );
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          value.environmentId === previous[index]?.environmentId &&
          value.label === previous[index]?.label,
      )
      ? previous
      : next;
  });
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) return null;
      const next = projectEnvironmentConnectionSummary(environmentId, presentation);
      const previous = Option.getOrNull(get.self<EnvironmentConnectionSummary | null>());
      if (
        previous !== null &&
        previous.environmentId === next.environmentId &&
        previous.environmentLabel === next.environmentLabel &&
        previous.displayUrl === next.displayUrl &&
        previous.isEnabled === next.isEnabled &&
        previous.connectionState === next.connectionState &&
        previous.connectionError === next.connectionError &&
        previous.connectionErrorTraceId === next.connectionErrorTraceId
      )
        return previous;
      return next;
    }),
  );
  const environmentsAtom = Atom.make((get) => {
    const next: Array<EnvironmentConnectionSummary> = [];
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const environment = get(environmentAtom(environmentId));
      if (environment !== null) next.push(environment);
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentConnectionSummary>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((value, index) => value === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("environment-connection-summaries"));
  const connectedEnvironmentIdsAtom = Atom.make((get) => {
    const next = get(environmentIdsAtom).filter((id) =>
      isEnvironmentConnected(get(environmentAtom(id))?.connectionState),
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  // What thread lists read instead of the connected set: the same phases, held back for the
  // grace window so a dropped socket that reconnects in seconds never moves a row.
  const reachabilityAtom = Atom.make((get) => {
    const phases = new Map<EnvironmentId, EnvironmentConnectionPhase>();
    for (const id of get(environmentIdsAtom)) {
      // The primary computer serves this client: with it down the whole app is, so there is no
      // column to move its threads to, and the sidebar's offline banner speaks for it.
      if (get(input.presentationAtom(id))?.entry.target._tag === "PrimaryConnectionTarget")
        continue;
      const environment = get(environmentAtom(id));
      if (environment !== null) phases.set(id, environment.connectionState);
    }
    const now = input.now?.() ?? Date.now();
    const { reachability, nextCheckAt } = resolveEnvironmentReachability({
      phases,
      previous:
        Option.getOrNull(get.self<EnvironmentReachability>()) ?? INITIAL_ENVIRONMENT_REACHABILITY,
      now,
    });
    if (nextCheckAt !== null) {
      const timer = setTimeout(() => get.refreshSelf(), Math.max(0, nextCheckAt - now));
      get.addFinalizer(() => clearTimeout(timer));
    }
    return reachability;
  }).pipe(Atom.withLabel("environment-reachability"));
  const disconnectedEnvironmentIdsAtom = Atom.make(
    (get) => get(reachabilityAtom).disconnected,
  ).pipe(Atom.withLabel("environment-disconnected-ids"));
  const machineByIdAtom = Atom.make((get) => {
    const next = new Map(
      get(environmentIdsAtom).map(
        (environmentId) =>
          [
            environmentId,
            resolveEnvironmentMachineKind(
              get(input.presentationAtom(environmentId))?.serverConfig ?? null,
            ),
          ] as const,
      ),
    );
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentMachineKind>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  });
  // Known from the catalog alone. Waiting for a server config made the sidebar's PR entry appear
  // a beat after its neighbours; the PR page shows its own loading state until a config arrives.
  const pullRequestsSupportedAtom = Atom.make((get) => get(environmentIdsAtom).length > 0);
  return {
    environmentIdsAtom,
    connectedEnvironmentIdsAtom,
    disconnectedEnvironmentIdsAtom,
    identitiesAtom,
    environmentsAtom,
    machineByIdAtom,
    pullRequestsSupportedAtom,
  };
}
