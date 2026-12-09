import { describe, expect, it } from "vite-plus/test";

import type { ResourceTelemetryProcess } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  formatSampleIntervalText,
  hostThermalStateLabel,
  resourceSourceStatusLabel,
  visibleResourceTelemetryProcesses,
} from "./ResourceTelemetryDiagnostics.logic";

describe("formatSampleIntervalText", () => {
  it("writes Chinese units", () => {
    expect(formatSampleIntervalText(500, "healthy")).toBe("每 500 毫秒采样一次");
    expect(formatSampleIntervalText(1_000, "healthy")).toBe("每 1 秒采样一次");
    expect(formatSampleIntervalText(2_500, "healthy")).toBe("每 2.5 秒采样一次");
  });

  it("says unavailable instead of every 0 ms", () => {
    expect(formatSampleIntervalText(0, "unavailable")).toBe("采样不可用");
    expect(formatSampleIntervalText(0, "healthy")).toBe("采样不可用");
    expect(formatSampleIntervalText(2_000, "stopped")).toBe("采样不可用");
  });
});

describe("status and thermal labels", () => {
  it("never leaks the enum value", () => {
    for (const status of ["starting", "healthy", "degraded", "unavailable", "stopped"] as const) {
      expect(resourceSourceStatusLabel(status)).toMatch(/^[一-龥]+$/);
    }
    for (const state of ["unknown", "nominal", "fair", "serious", "critical"] as const) {
      expect(hostThermalStateLabel(state)).toMatch(/^[一-龥]+$/);
    }
    expect(resourceSourceStatusLabel("unavailable")).toBe("不可用");
    expect(hostThermalStateLabel("unknown")).toBe("未知");
  });
});

const process = (pid: number, ppid: number, depth: number): ResourceTelemetryProcess => ({
  identity: { pid, startTimeMs: pid * 1_000 },
  ppid,
  childPids: [],
  depth,
  name: `process-${pid}`,
  command: `process-${pid}`,
  status: "Running",
  category: pid === 1 ? "server" : "server-child",
  cpuPercent: 0,
  cpuTimeMs: 0,
  residentBytes: 0,
  peakResidentBytes: 0,
  virtualBytes: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  ioSemantics: "storage",
  runTimeMs: 0,
  firstSeenAt: DateTime.makeUnsafe(0),
  lastSeenAt: DateTime.makeUnsafe(0),
});

describe("visibleResourceTelemetryProcesses", () => {
  it("hides descendants by parentage even when rows are not depth-first", () => {
    const processes = [
      process(1, 0, 0),
      process(10, 0, 0),
      process(2, 1, 1),
      process(11, 10, 1),
      process(3, 2, 2),
    ];

    expect(visibleResourceTelemetryProcesses(processes, new Set(["1:1000"]))).toEqual([
      processes[0],
      processes[1],
      processes[3],
    ]);
  });
});
