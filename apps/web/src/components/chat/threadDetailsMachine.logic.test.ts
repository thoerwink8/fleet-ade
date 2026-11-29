import { describe, expect, it } from "vite-plus/test";

import { buildMachineRows, computerValue } from "./threadDetailsMachine.logic";

describe("computer and worktree rows", () => {
  it("says 本机 when the session runs on this computer", () => {
    const rows = buildMachineRows({
      environment: { label: "dev-a", isPrimary: true },
      worktreePath: "D:\\work\\repo\\.worktrees\\feat-x",
      envMode: "worktree",
    });
    expect(rows).toEqual([
      { id: "computer", label: "电脑", value: "本机" },
      {
        id: "worktree",
        label: "工作树",
        value: "feat-x",
        title: "D:\\work\\repo\\.worktrees\\feat-x",
      },
    ]);
  });

  it("names the other computer when the session runs across computers", () => {
    expect(computerValue({ label: " dev-b ", isPrimary: false })).toBe("dev-b");
    expect(computerValue({ label: "  ", isPrimary: false })).toBe("另一台电脑");
  });

  it("reads the project directory or a not-yet-created worktree when there is no path", () => {
    const base = { environment: null, worktreePath: null } as const;
    expect(buildMachineRows({ ...base, envMode: "local" })[1]?.value).toBe("项目目录");
    expect(buildMachineRows({ ...base, envMode: "worktree" })[1]?.value).toBe("新工作树");
  });

  it("takes the last segment of a posix path with a trailing slash", () => {
    expect(
      buildMachineRows({
        environment: null,
        worktreePath: "/srv/repo/wt/feat-y/",
        envMode: "worktree",
      })[1]?.value,
    ).toBe("feat-y");
  });
});
