import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildMachineRows, computerValue } from "./threadDetailsMachine.logic";

const env = (label: string, isPrimary: boolean) => ({
  environmentId: EnvironmentId.make("env-1"),
  label,
  isPrimary,
});

describe("computer and worktree rows", () => {
  it("says 本机 for the primary backend only in the desktop app", () => {
    const rows = buildMachineRows({
      environment: env("Local environment", true),
      isDesktop: true,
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

  it("does not claim 本机 for a browser or phone connected to the primary backend", () => {
    expect(computerValue(env("Local environment", true), false)).toBe("主电脑");
    expect(computerValue(env("dev-a", true), false)).toBe("dev-a");
    expect(computerValue(env("dev-a", true), true)).toBe("dev-a");
  });

  it("names the other computer across computers", () => {
    expect(computerValue(env(" dev-b ", false), true)).toBe("dev-b");
    expect(computerValue(env("dev-b", false), false)).toBe("dev-b");
  });

  it("falls back to the computer id when the name is empty", () => {
    expect(computerValue(env("  ", false), true)).toBe("env-1");
  });

  it("makes no guess when the environment is not listed", () => {
    expect(computerValue(null, true)).toBe("另一台电脑");
    expect(computerValue(null, false)).toBe("另一台电脑");
  });

  it("reads the project directory or a not-yet-created worktree when there is no path", () => {
    const base = { environment: null, isDesktop: true, worktreePath: null } as const;
    expect(buildMachineRows({ ...base, envMode: "local" })[1]?.value).toBe("项目目录");
    expect(buildMachineRows({ ...base, envMode: "worktree" })[1]?.value).toBe("新工作树");
  });

  it("takes the last segment of a posix path with a trailing slash", () => {
    expect(
      buildMachineRows({
        environment: null,
        isDesktop: false,
        worktreePath: "/srv/repo/wt/feat-y/",
        envMode: "worktree",
      })[1]?.value,
    ).toBe("feat-y");
  });
});
