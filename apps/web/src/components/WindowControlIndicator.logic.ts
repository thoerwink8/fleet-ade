export function resolveWindowControlIndicator(allowed: boolean) {
  return allowed ? { message: "命令行可控制此窗口", actionLabel: "关闭控制" } : null;
}
