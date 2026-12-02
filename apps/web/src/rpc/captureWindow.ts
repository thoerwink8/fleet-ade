import type { DesktopBridge } from "@t3tools/contracts";

export async function captureWindow(bridge: Pick<DesktopBridge, "capturePage"> | undefined) {
  const png = await bridge?.capturePage?.();
  return png ? { kind: "screenshot" as const, png } : { kind: "unsupported" as const };
}
