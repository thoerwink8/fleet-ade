import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildChangesRevision,
  buildChildPullRequestRows,
  CHANGED_FILES_VISIBLE,
  CHANGED_FILES_MAX,
  shortDirectory,
  summarizeChildPullRequests,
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

  const granted = { canReadFiles: true, isPending: false, error: null };
  it.each([
    [{ isRepo: false, access: granted, files: null, failed: false }, "unavailable"],
    [
      {
        isRepo: true,
        access: { canReadFiles: false, isPending: true, error: null },
        files: null,
        failed: false,
      },
      "loading",
    ],
    [
      {
        isRepo: true,
        access: { canReadFiles: false, isPending: false, error: "这台电脑未连接。" },
        files: null,
        failed: false,
      },
      "error",
    ],
    [
      {
        isRepo: true,
        access: { canReadFiles: false, isPending: false, error: null },
        files: null,
        failed: false,
      },
      "noAccess",
    ],
    [{ isRepo: true, access: granted, files: null, failed: false }, "loading"],
    [{ isRepo: true, access: granted, files: null, failed: true }, "error"],
    [{ isRepo: true, access: granted, files: [], failed: false }, "empty"],
    [{ isRepo: true, access: granted, files: [file("a", 1, 1)], failed: true }, "files"],
  ] as const)("resolves the list state %#", (input, kind) => {
    expect(resolveChangedFilesState(input).kind).toBe(kind);
  });

  it("caps an expanded list and says how many the diff panel holds beyond it", () => {
    const files = Array.from({ length: CHANGED_FILES_MAX + 5 }, (_, i) => file(`f${i}.ts`, 1, 0));
    const open = presentChangedFiles(files, true);
    expect(open.rows).toHaveLength(CHANGED_FILES_MAX);
    expect(open).toMatchObject({ hiddenCount: 0, overflowCount: 5 });
    expect(presentChangedFiles(files, false)).toMatchObject({ overflowCount: 0 });
  });

  it("marks files that share a name, root files included", () => {
    const model = presentChangedFiles(
      [
        file("a/index.ts", 1, 0),
        file("b/index.ts", 1, 0),
        file("package.json", 1, 0),
        file("web/package.json", 1, 0),
        file("only.ts", 1, 0),
      ],
      true,
    );
    expect(model.rows.map((row) => row.ambiguous)).toEqual([true, true, true, true, false]);
  });

  it("shows the last two folders so same-named files read apart", () => {
    expect(shortDirectory("a")).toBe("a");
    expect(shortDirectory("a/b")).toBe("a/b");
    expect(shortDirectory("apps/web/src/chat")).toBe("…/src/chat");
    expect(
      presentChangedFiles([file("apps/web/src/index.ts", 1, 0)], false).rows[0]?.directory,
    ).toBe("…/web/src");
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
  const child = (threadId: string, pullRequests: ThreadPullRequestLink[] | null) => ({
    threadId,
    title: threadId,
    pullRequests,
  });

  it("is empty when no child opened one", () => {
    expect(buildChildPullRequestRows([])).toEqual([]);
    expect(summarizeChildPullRequests([child("c1", [])])).toEqual({ kind: "none" });
  });

  it("lists one pull request with its number, title and state", () => {
    const summary = summarizeChildPullRequests([child("c1", [link(12)])]);
    expect(summary.kind).toBe("rows");
    expect(summary.kind === "rows" && summary.rows[0]).toMatchObject({
      number: 12,
      title: "PR 12",
      state: "open",
      childThreadId: "c1",
    });
  });

  it("lists several in child order, once each, and keeps a row the host has not read yet", () => {
    const rows = buildChildPullRequestRows([
      child("c1", [link(3), link(4, {}, null)]),
      child("c2", [link(3), link(9)]),
    ]);
    expect(rows.map((row) => [row.number, row.childThreadId])).toEqual([
      [3, "c1"],
      [4, "c1"],
      [9, "c2"],
    ]);
    expect(rows[1]).toMatchObject({ title: null, state: null });
  });

  it("calls a child with no shell here 未同步, never one with no pull request", () => {
    expect(summarizeChildPullRequests([child("c1", []), child("r1", null)])).toEqual({
      kind: "unsynced",
      unsynced: 1,
    });
    const mixed = summarizeChildPullRequests([child("c1", [link(2)]), child("r1", null)]);
    expect(mixed).toMatchObject({ kind: "rows", unsynced: 1 });
  });
});
