import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildChangesRevision,
  buildChildPullRequestRows,
  CHANGED_FILES_VISIBLE,
  mergeChildSessions,
  presentChangedFiles,
  resolveChangedFilesState,
} from "./threadDetailsChanges.logic";

const file = (path: string, additions: number, deletions: number) => ({
  path,
  previousPath: null,
  additions,
  deletions,
});

function link(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
  title: string | null = `PR ${number}`,
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/repo",
    number,
    url: `https://github.com/acme/repo/pull/${number}`,
    source: "agent",
    linkedAt: "2026-11-29T00:00:00.000Z",
    snapshot:
      title === null
        ? null
        : {
            state: "open",
            title,
            headBranch: "feat",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-11-29T00:00:00.000Z",
          },
    stack: null,
    ...overrides,
  } as ThreadPullRequestLink;
}

describe("changed files", () => {
  it("splits the name from the folder and totals the lines", () => {
    const model = presentChangedFiles([file("src/a/b.ts", 3, 1), file("README.md", 2, 0)], false);
    expect(model.rows[0]).toMatchObject({ name: "b.ts", directory: "src/a", additions: 3 });
    expect(model.rows[1]).toMatchObject({ name: "README.md", directory: "" });
    expect(model).toMatchObject({ additions: 5, deletions: 1, hiddenCount: 0 });
  });

  it("folds files past the limit until expanded, and totals still count them all", () => {
    const files = Array.from({ length: CHANGED_FILES_VISIBLE + 3 }, (_, i) =>
      file(`f${i}.ts`, 1, 0),
    );
    const folded = presentChangedFiles(files, false);
    expect(folded.rows).toHaveLength(CHANGED_FILES_VISIBLE);
    expect(folded.hiddenCount).toBe(3);
    expect(folded.additions).toBe(CHANGED_FILES_VISIBLE + 3);
    expect(presentChangedFiles(files, true)).toMatchObject({ hiddenCount: 0 });
  });

  it.each([
    [{ isRepo: false, canReadFiles: true, files: null, failed: false }, "unavailable"],
    [{ isRepo: true, canReadFiles: false, files: null, failed: false }, "noAccess"],
    [{ isRepo: true, canReadFiles: true, files: null, failed: false }, "loading"],
    [{ isRepo: true, canReadFiles: true, files: null, failed: true }, "error"],
    [{ isRepo: true, canReadFiles: true, files: [], failed: false }, "empty"],
    [{ isRepo: true, canReadFiles: true, files: [file("a", 1, 1)], failed: true }, "files"],
  ] as const)("resolves the list state %#", (input, kind) => {
    expect(resolveChangedFilesState(input).kind).toBe(kind);
  });

  it("changes the revision when the totals move", () => {
    const base = {
      workspaceMutationId: "m",
      refName: "feat",
      workingTree: { insertions: 1, deletions: 0 },
    };
    expect(buildChangesRevision(base)).not.toBe(
      buildChangesRevision({ ...base, workingTree: { insertions: 2, deletions: 0 } }),
    );
  });
});

describe("child session pull requests", () => {
  it("is empty when no child opened one", () => {
    expect(buildChildPullRequestRows([])).toEqual([]);
    expect(buildChildPullRequestRows([{ threadId: "c1", title: "a", pullRequests: [] }])).toEqual(
      [],
    );
  });

  it("lists one pull request with its number, title and state", () => {
    const rows = buildChildPullRequestRows([
      { threadId: "c1", title: "fix", pullRequests: [link(12)] },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      number: 12,
      title: "PR 12",
      state: "open",
      childThreadId: "c1",
    });
  });

  it("lists several in child order, once each, and keeps a row the host has not read yet", () => {
    const rows = buildChildPullRequestRows([
      { threadId: "c1", title: "a", pullRequests: [link(3), link(4, {}, null)] },
      { threadId: "c2", title: "b", pullRequests: [link(3), link(9)] },
    ]);
    expect(rows.map((row) => [row.number, row.childThreadId])).toEqual([
      [3, "c1"],
      [4, "c1"],
      [9, "c2"],
    ]);
    expect(rows[1]).toMatchObject({ title: null, state: null });
  });
});

describe("merging a child from the list and from live shells", () => {
  it("makes one row per child, with the live pull requests and the listed title", () => {
    const merged = mergeChildSessions(
      [{ environmentId: "e1", threadId: "c1", title: "listed", pullRequests: null }],
      [
        { environmentId: "e1", threadId: "c1", title: "shell", pullRequests: [link(5)] },
        { environmentId: "e1", threadId: "c2", title: "only live", pullRequests: [] },
      ],
    );
    expect(merged.map((child) => [child.threadId, child.title, child.pullRequests.length])).toEqual(
      [
        ["c1", "listed", 1],
        ["c2", "only live", 0],
      ],
    );
  });

  it("keeps a listed child with no shell, such as one on another computer", () => {
    const merged = mergeChildSessions(
      [{ environmentId: "e2", threadId: "r1", title: null, pullRequests: null }],
      [],
    );
    expect(merged).toEqual([{ threadId: "r1", title: null, pullRequests: [] }]);
  });
});
