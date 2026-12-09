import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { DISCONNECT_GRACE_MS } from "../connection/reachability.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(environmentId: EnvironmentId, label = environmentId as string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: {}, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("offers pull requests as soon as an environment is known, before any config loads", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.catalog, { isReady: false, entries: new Map() });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("environment label", () => {
  const named = (label: string) =>
    ({
      cwd: "/workspace",
      environment: { capabilities: {}, platform: { machine: "desktop" }, label },
    }) as ServerConfig;

  it("shows the name the server reports and goes back to the saved one without a config", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.full.presentationsAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), named("Big Box"));
      const renamed = h.registry.get(h.full.presentationAtom(FIRST));
      expect(renamed?.entry.target.label).toBe("Big Box");
      expect(renamed?.entry.target._tag).toBe("PrimaryConnectionTarget");
      expect(h.registry.get(h.full.presentationAtom(SECOND))?.entry.target.label).toBe("second");
      expect(h.registry.get(h.identitiesAtom)).toEqual([
        { environmentId: FIRST, label: "Big Box" },
        { environmentId: SECOND, label: "second" },
      ]);
      expect(h.registry.get(h.environmentsAtom)[0]?.environmentLabel).toBe("Big Box");

      h.registry.set(h.configs(FIRST), { ...named("Big Box"), cwd: "/elsewhere" });
      expect(h.registry.get(h.full.presentationAtom(FIRST))?.entry).toBe(renamed?.entry);

      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.full.presentationAtom(FIRST))?.entry.target.label).toBe("first");
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("leaves out unsupported environments", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), unsupportedReason: "Server is too old." }],
        ]),
      });
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection presentation", () => {
  it("presents an enabled environment as connecting until its supervisor reports", () => {
    const h = harness();
    const phase = () => h.registry.get(h.full.presentationAtom(FIRST))?.connection.phase;
    const stop = h.registry.subscribe(h.full.presentationAtom(FIRST), () => {});
    try {
      expect(phase()).toBe("connecting");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(phase()).toBe("available");
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(phase()).toBe("available");
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("disconnected environment ids", () => {
  const withPhase = (phase: SupervisorConnectionState["phase"]): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
    attempt: phase === "connected" ? 0 : 2,
  });
  const remote = (environmentId: EnvironmentId) => ({
    ...entry(environmentId),
    target: new BearerConnectionTarget({
      environmentId,
      label: environmentId as string,
      connectionId: environmentId as string,
    }),
  });
  function reachabilityHarness(
    entries: ReadonlyArray<ReturnType<typeof entry> | ReturnType<typeof remote>> = [
      remote(FIRST),
      remote(SECOND),
    ],
  ) {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map(entries.map((item) => [item.target.environmentId, item])),
    });
    const states = Atom.family((_id: EnvironmentId) =>
      Atom.make(AsyncResult.success(withPhase("connected"))),
    );
    const full = createEnvironmentPresentationAtoms({
      catalogValueAtom: catalog,
      stateAtom: states,
      serverConfigValueAtom: () => Atom.make<ServerConfig | null>(null),
    });
    const summaries = createEnvironmentSummaryAtoms({
      catalogValueAtom: catalog,
      presentationAtom: full.presentationAtom,
    });
    const registry = AtomRegistry.make();
    const seen: Array<ReadonlyArray<EnvironmentId>> = [];
    const stop = registry.subscribe(summaries.disconnectedEnvironmentIdsAtom, (ids) =>
      seen.push([...ids]),
    );
    const setPhase = (id: EnvironmentId, phase: SupervisorConnectionState["phase"]) =>
      registry.set(states(id), AsyncResult.success(withPhase(phase)));
    return {
      ...summaries,
      registry,
      seen,
      setPhase,
      ids: () => [...registry.get(summaries.disconnectedEnvironmentIdsAtom)],
      dispose: () => {
        stop();
        registry.dispose();
      },
    };
  }

  it("lists a dropped environment only after the grace window, and drops it again on reconnect", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = reachabilityHarness();
    try {
      h.setPhase(FIRST, "backoff");
      vi.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
      expect(h.ids()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(h.ids()).toEqual([FIRST]);
      h.setPhase(FIRST, "connected");
      expect(h.ids()).toEqual([]);
      expect(h.seen).toEqual([[FIRST], []]);
    } finally {
      h.dispose();
      vi.useRealTimers();
    }
  });

  it("never tells subscribers about a drop that reconnects inside the window", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = reachabilityHarness();
    try {
      h.setPhase(SECOND, "backoff");
      vi.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
      h.setPhase(SECOND, "connected");
      vi.advanceTimersByTime(DISCONNECT_GRACE_MS * 3);
      expect(h.seen).toEqual([]);
      expect(h.ids()).toEqual([]);
    } finally {
      h.dispose();
      vi.useRealTimers();
    }
  });

  it("lists an environment that waits on the user at once, without a timer", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = reachabilityHarness();
    try {
      h.setPhase(FIRST, "blocked");
      expect(h.ids()).toEqual([FIRST]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      h.dispose();
      vi.useRealTimers();
    }
  });

  it("never lists the primary computer: the sidebar's banner speaks for it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = reachabilityHarness([entry(FIRST), remote(SECOND)]);
    try {
      h.setPhase(FIRST, "blocked");
      h.setPhase(SECOND, "blocked");
      vi.advanceTimersByTime(DISCONNECT_GRACE_MS * 2);
      expect(h.ids()).toEqual([SECOND]);
    } finally {
      h.dispose();
      vi.useRealTimers();
    }
  });
});
