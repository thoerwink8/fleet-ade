import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import {
  partitionSidebarThreads,
  threadShellKey,
  type SidebarThreadPartitionInput,
} from "./Sidebar.partition.logic";

const LOCAL = EnvironmentId.make("local");
const MAC = EnvironmentId.make("mac");
const PROJECT = ProjectId.make("project");

function thread(environmentId: EnvironmentId, id: string, overrides = {}) {
  return makeThreadFixture({
    environmentId,
    projectId: PROJECT,
    id: ThreadId.make(id),
    title: id,
    runtime: null,
    turnCount: 1,
    ...overrides,
  });
}

/** A finished run that failed and was never visited: it waits under 等你处理. */
function failed(environmentId: EnvironmentId, id: string) {
  return thread(environmentId, id, {
    latestRun: {
      runId: RunId.make(`run-${id}`),
      status: "failed",
      requestedAt: null,
      startedAt: null,
      completedAt: "2026-03-09T10:00:00.000Z",
      assistantMessageId: null,
    },
  });
}

function partition(
  threads: SidebarThreadPartitionInput["threads"],
  disconnected: ReadonlyArray<EnvironmentId> = [],
  overrides: Partial<SidebarThreadPartitionInput> = {},
) {
  return partitionSidebarThreads({
    threads,
    scopedProjectKeys: null,
    nestedUnderParent: new Set(),
    serverConfigs: new Map(),
    connectedEnvironmentIds: [LOCAL, MAC].filter((id) => !disconnected.includes(id)),
    disconnectedEnvironmentIds: new Set(disconnected),
    optimisticDrop: null,
    workingShelfEnabled: false,
    sortActiveBySend: false,
    clockKey: "",
    routeRowThreadKey: null,
    lastVisitedAtById: {},
    ...overrides,
  });
}

const keys = (threads: ReadonlyArray<{ environmentId: EnvironmentId; id: ThreadId }>) =>
  threads.map(threadShellKey);

/** Every list the sidebar draws or counts a row in. */
function sections(result: ReturnType<typeof partition>) {
  return {
    attention: keys(result.attentionThreads),
    pinned: keys(result.pinnedThreads),
    active: keys(result.activeThreads),
    working: keys(result.workingThreads),
    snoozed: keys(result.snoozedThreads),
    settled: keys(result.settledThreads),
    commander: keys(result.commanderThreads),
    disconnected: keys(result.disconnectedThreads),
  };
}

const total = (result: ReturnType<typeof partition>) =>
  Object.values(sections(result)).reduce((sum, list) => sum + list.length, 0);

describe("partitionSidebarThreads with disconnected environments", () => {
  const rows = [
    failed(LOCAL, "local-failed"),
    thread(LOCAL, "local-idle"),
    failed(MAC, "mac-failed"),
    thread(MAC, "mac-idle"),
  ];

  it("moves a disconnected environment's rows, 等你处理 ones too, out of every section into the column", () => {
    const connected = sections(partition(rows));
    expect(connected.attention).toContain("mac:mac-failed");
    expect(connected.disconnected).toEqual([]);

    const result = partition(rows, [MAC]);
    expect(sections(result)).toMatchObject({
      attention: ["local:local-failed"],
      active: ["local:local-idle"],
      disconnected: expect.arrayContaining(["mac:mac-failed", "mac:mac-idle"]),
    });
    expect(result.disconnectedThreads).toHaveLength(2);
  });

  it("puts the rows back in the sections they left when the environment reconnects", () => {
    const before = sections(partition(rows));
    const during = sections(partition(rows, [MAC]));
    const after = sections(partition(rows));
    expect(during).not.toEqual(before);
    expect(after).toEqual(before);
  });

  it("counts every listed row exactly once, connected or not", () => {
    for (const disconnected of [[], [MAC], [LOCAL], [LOCAL, MAC]]) {
      const result = partition(rows, disconnected);
      expect(total(result)).toBe(rows.length);
      expect(result.disconnectedThreads).toHaveLength(
        rows.filter((row) => disconnected.includes(row.environmentId)).length,
      );
    }
  });

  it("leaves the 等你处理 count to the connected environments", () => {
    expect(partition(rows).attentionThreads).toHaveLength(2);
    expect(partition(rows, [MAC]).attentionThreads).toHaveLength(1);
    expect(partition(rows, [LOCAL, MAC]).attentionThreads).toHaveLength(0);
  });

  it("applies the project filter to the column as it does to the sections", () => {
    const other = ProjectId.make("other");
    const scoped = partition([...rows, thread(MAC, "mac-other", { projectId: other })], [MAC], {
      scopedProjectKeys: new Set([`${MAC}:${PROJECT}`]),
    });
    expect(sections(scoped).disconnected).toEqual(
      expect.arrayContaining(["mac:mac-failed", "mac:mac-idle"]),
    );
    expect(sections(scoped).disconnected).not.toContain("mac:mac-other");
    expect(total(scoped)).toBe(2);
  });

  it("decides on the top-level row, so a disconnected parent takes the whole group", () => {
    const child = thread(MAC, "mac-child");
    const parent = thread(MAC, "mac-parent");
    const nestedUnderParent = new Set([threadKey({ environmentId: MAC, threadId: child.id })]);
    const result = partition([parent, child, thread(LOCAL, "local-idle")], [MAC], {
      nestedUnderParent,
    });
    expect(sections(result).disconnected).toEqual(["mac:mac-parent"]);
    expect(sections(result).active).toEqual(["local:local-idle"]);
    // The nested session has no row of its own in either place; it renders under its parent.
    expect(total(result)).toBe(2);
  });

  it("keeps the identity of rows that stay, so an environment change leaves their rows alone", () => {
    const stays = rows.filter((row) => row.environmentId === LOCAL);
    const before = partition(rows);
    const after = partition(rows, [MAC]);
    for (const row of stays) {
      const pick = (result: typeof before) =>
        [...result.attentionThreads, ...result.activeThreads].find(
          (candidate) => candidate === row,
        );
      expect(pick(after)).toBe(pick(before));
      expect(pick(after)).toBeDefined();
    }
  });

  it("lists nothing in the column when no environment is disconnected", () => {
    const result = partition(rows);
    expect(result.disconnectedThreads).toEqual([]);
    expect(total(result)).toBe(rows.length);
  });
});

describe("partitionSidebarThreads with a computer filter", () => {
  const rows = [
    failed(LOCAL, "local-failed"),
    thread(LOCAL, "local-idle"),
    failed(MAC, "mac-failed"),
    failed(MAC, "mac-failed-2"),
    thread(MAC, "mac-idle"),
  ];

  it("lists only the chosen computer's rows and counts the others under 等你处理", () => {
    const result = partition(rows, [], { environmentFilterId: LOCAL });
    expect(sections(result)).toMatchObject({
      attention: ["local:local-failed"],
      active: ["local:local-idle"],
    });
    expect(total(result)).toBe(2);
    expect([...result.hiddenAttentionByEnvironment]).toEqual([[MAC, 2]]);
    expect(keys(result.visibleThreads)).toEqual(["local:local-failed", "local:local-idle"]);
  });

  it("lists everything, and counts nothing hidden, without a filter", () => {
    const result = partition(rows);
    expect(total(result)).toBe(rows.length);
    expect(result.hiddenAttentionByEnvironment.size).toBe(0);
  });

  it("counts a hidden computer's state change as it happens", () => {
    const before = partition(rows, [], { environmentFilterId: LOCAL });
    const visited = rows.map((row) =>
      row.id === "mac-failed" ? { ...row, lastVisitedAt: "2026-03-09T11:00:00.000Z" } : row,
    );
    const after = partition(visited, [], { environmentFilterId: LOCAL });
    expect(before.hiddenAttentionByEnvironment.get(MAC)).toBe(2);
    expect(after.hiddenAttentionByEnvironment.get(MAC)).toBe(1);
  });

  it("makes the disconnected column follow the filter and counts nothing for an unreachable computer", () => {
    const toMac = partition(rows, [MAC], { environmentFilterId: MAC });
    expect(sections(toMac).disconnected).toHaveLength(3);
    expect(total(toMac)).toBe(3);
    expect(toMac.hiddenAttentionByEnvironment.get(LOCAL)).toBe(1);

    const toLocal = partition(rows, [MAC], { environmentFilterId: LOCAL });
    expect(toLocal.disconnectedThreads).toEqual([]);
    expect(toLocal.hiddenAttentionByEnvironment.size).toBe(0);
  });

  it("keeps the open row of a hidden computer without counting it twice", () => {
    const result = partition(rows, [], {
      environmentFilterId: LOCAL,
      routeRowThreadKey: "mac:mac-idle",
    });
    expect(keys(result.visibleThreads)).toContain("mac:mac-idle");
    expect(total(result)).toBe(3);
    expect(result.hiddenAttentionByEnvironment.get(MAC)).toBe(2);
  });
});
