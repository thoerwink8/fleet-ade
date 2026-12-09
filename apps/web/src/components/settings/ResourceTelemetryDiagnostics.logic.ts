import type {
  HostPowerThermalState,
  ResourceTelemetryProcess,
  ResourceTelemetrySourceStatus,
} from "@t3tools/contracts";

export function processIdentityKey(process: Pick<ResourceTelemetryProcess, "identity">): string {
  return `${process.identity.pid}:${process.identity.startTimeMs}`;
}

export function visibleResourceTelemetryProcesses(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<ResourceTelemetryProcess> {
  const childrenByParent = new Map<number, ResourceTelemetryProcess[]>();
  for (const process of processes) {
    const children = childrenByParent.get(process.ppid) ?? [];
    children.push(process);
    childrenByParent.set(process.ppid, children);
  }

  const hidden = new Set<string>();
  const hideDescendants = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      const key = processIdentityKey(child);
      if (hidden.has(key)) continue;
      hidden.add(key);
      hideDescendants(child.identity.pid);
    }
  };
  for (const process of processes) {
    if (collapsed.has(processIdentityKey(process))) {
      hideDescendants(process.identity.pid);
    }
  }
  return processes.filter((process) => !hidden.has(processIdentityKey(process)));
}

export function shouldShowResourceMonitorRetry(input: {
  readonly nativeStatus: ResourceTelemetrySourceStatus | null;
  readonly error: string | null;
}): boolean {
  return (
    (input.nativeStatus === null && input.error !== null) ||
    input.nativeStatus === "degraded" ||
    input.nativeStatus === "unavailable" ||
    input.nativeStatus === "stopped"
  );
}

export function resourceHistoryBarHeight(input: {
  readonly value: number;
  readonly max: number;
  readonly minimumVisiblePercent: number;
}): number {
  if (input.value <= 0) return 0;
  return Math.max(input.minimumVisiblePercent, (input.value / Math.max(1, input.max)) * 100);
}

export function resourceHistoryCpuScaleMax(
  buckets: ReadonlyArray<{ readonly avgCpuPercent: number }>,
): number {
  return Math.max(1, ...buckets.map((bucket) => bucket.avgCpuPercent));
}

export function resourceSourceStatusLabel(status: ResourceTelemetrySourceStatus): string {
  switch (status) {
    case "starting":
      return "启动中";
    case "healthy":
      return "正常";
    case "degraded":
      return "降级";
    case "unavailable":
      return "不可用";
    case "stopped":
      return "已停止";
  }
}

export function hostThermalStateLabel(state: HostPowerThermalState): string {
  switch (state) {
    case "nominal":
      return "正常";
    case "fair":
      return "略高";
    case "serious":
      return "较高";
    case "critical":
      return "严重";
    case "unknown":
      return "未知";
  }
}

/** A monitor that is not running reports a 0 ms interval; say it is unavailable rather than "every 0 ms". */
export function formatSampleIntervalText(
  valueMs: number,
  nativeStatus: ResourceTelemetrySourceStatus,
): string {
  if (nativeStatus === "unavailable" || nativeStatus === "stopped" || !(valueMs > 0)) {
    return "采样不可用";
  }
  if (valueMs < 1_000) return `每 ${Math.round(valueMs)} 毫秒采样一次`;
  const seconds = valueMs / 1_000;
  return `每 ${seconds.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 秒采样一次`;
}
