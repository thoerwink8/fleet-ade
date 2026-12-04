// @effect-diagnostics nodeBuiltinImport:off - asserts the seeded files on disk.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  classifyRole,
  findExecutable,
  medianOf,
  parseArgs,
  renderReport,
  seedHome,
  summarize,
  type ProcessSample,
  type ScenarioResult,
} from "./resource-baseline.ts";

const sample = (overrides: Partial<ProcessSample>): ProcessSample => ({
  pid: 1,
  ppid: 0,
  name: "process",
  command: "process",
  cpuTimeMs: 0,
  residentBytes: 0,
  ...overrides,
});

describe("resource baseline", () => {
  it("parses the measurement options", () => {
    expect(
      parseArgs([
        "--app",
        "release/win-unpacked",
        "--runs",
        "1",
        "--only",
        "streaming,idle-2min",
        "--turns",
        "5",
      ]),
    ).toMatchObject({
      runs: 1,
      only: ["streaming", "idle-2min"],
      turns: 5,
      comparison: undefined,
    });
    expect(() => parseArgs([])).toThrow(/--app/);
    expect(() => parseArgs(["--app", "dir", "--runs", "0"])).toThrow(/--runs/);
  });

  it("finds the one packaged executable", () => {
    const appDir = NodePath.join(import.meta.dirname, "..", "release", "win-unpacked");
    if (process.platform !== "win32") return;
    expect(findExecutable(appDir)).toMatch(/\.exe$/);
  });

  it("classifies processes by their role", () => {
    const identity = { mainPid: 10, serverPid: 20 };
    const descendants = new Set([21, 22]);
    const roleOf = (pid: number, command: string) =>
      classifyRole(command, { ...identity, pid, ppid: 0 }, descendants);
    expect(roleOf(10, "Fleet ADE.exe")).toBe("main");
    expect(roleOf(11, "Fleet ADE.exe --type=gpu-process")).toBe("gpu");
    expect(roleOf(12, "Fleet ADE.exe --type=renderer")).toBe("renderer");
    expect(roleOf(20, "Fleet ADE.exe bin.mjs")).toBe("server");
    expect(roleOf(21, "node dev-replay-agent.ts")).toBe("provider");
    expect(roleOf(30, "t3-resource-monitor.exe")).toBe("resource-monitor");
    expect(roleOf(13, "Fleet ADE.exe --type=utility")).toBe("other");
  });

  it("sums median memory and cpu growth per role", () => {
    const at = (atMs: number, processes: ReadonlyArray<ProcessSample>) => ({ atMs, processes });
    const summary = summarize(
      [
        at(0, [
          sample({ pid: 10, command: "app.exe", residentBytes: 100, cpuTimeMs: 0 }),
          sample({ pid: 20, command: "server", residentBytes: 50, cpuTimeMs: 0 }),
          sample({ pid: 21, ppid: 20, command: "agent", residentBytes: 10, cpuTimeMs: 0 }),
        ]),
        at(1_000, [
          sample({ pid: 10, command: "app.exe", residentBytes: 300, cpuTimeMs: 400 }),
          sample({ pid: 20, command: "server", residentBytes: 70, cpuTimeMs: 50 }),
          sample({ pid: 21, ppid: 20, command: "agent", residentBytes: 30, cpuTimeMs: 25 }),
        ]),
        at(2_000, [
          sample({ pid: 10, command: "app.exe", residentBytes: 200, cpuTimeMs: 900 }),
          sample({ pid: 20, command: "server", residentBytes: 90, cpuTimeMs: 80 }),
        ]),
      ],
      { mainPid: 10, serverPid: 20 },
    );
    expect(summary.durationSeconds).toBe(2);
    const byRole = new Map(summary.roles.map((role) => [role.role, role]));
    // Resident memory is the median of 100, 300, 200.
    expect(byRole.get("main")).toMatchObject({ residentBytes: 200, cpuSeconds: 0.9 });
    expect(byRole.get("server")).toMatchObject({ residentBytes: 70, cpuSeconds: 0.08 });
    // The provider exited mid-window, so its last observed growth still counts.
    expect(byRole.get("provider")).toMatchObject({ processes: 1, cpuSeconds: 0.025 });
  });

  it("takes the median run per role", () => {
    const run = (residentBytes: number, cpuSeconds: number): ScenarioResult => ({
      scenario: "idle-2min",
      durationSeconds: 120,
      roles: [{ role: "main", processes: 1, residentBytes, cpuSeconds }],
      traceBytesWritten: 512,
    });
    const median = medianOf([run(300, 9), run(100, 1), run(200, 4)]);
    expect(median.roles).toEqual([
      { role: "main", processes: 1, residentBytes: 200, cpuSeconds: 4 },
    ]);
  });

  it("renders one row per role", () => {
    const report = renderReport({
      commit: "abcdef",
      appDir: "release/win-unpacked",
      runs: 3,
      scenarios: [
        {
          scenario: "idle-2min",
          durationSeconds: 120,
          roles: [{ role: "main", processes: 1, residentBytes: 2 * 1024 * 1024, cpuSeconds: 0.5 }],
          traceBytesWritten: 512,
        },
      ],
      comparison: {
        name: "Mirasim.exe",
        reading: { role: "other", processes: 4, residentBytes: 1024 * 1024, cpuSeconds: 1 },
      },
    });
    expect(report).toContain("| idle-2min | main | 1 | 2.0 | 0.50 |");
    expect(report).toContain("| comparison:Mirasim.exe | all | 4 | 1.0 | 1.00 |");
    expect(report).toContain("| idle-2min | 512 |");
  });

  it("seeds settings the server accepts, aimed at the checkout's replay agent", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-baseline-seed-"));
    try {
      seedHome(home, process.execPath);
      const settings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(home, "userdata", "settings.json"), "utf8"),
      );
      const replay = settings.providerInstances.devReplay;
      expect(replay).toMatchObject({
        driver: "acpRegistry",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [
            expect.stringMatching(/apps[/\\]server[/\\]scripts[/\\]dev-replay-agent\.ts$/),
          ],
        },
      });
      for (const driver of [
        "codex",
        "claudeAgent",
        "cursor",
        "grok",
        "muse",
        "pi",
        "opencode",
        "antigravity",
      ]) {
        expect(settings.providerInstances[driver].enabled).toBe(false);
      }
      expect(NodeFS.existsSync(NodePath.join(home, "userdata", "statev2.sqlite"))).toBe(true);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
