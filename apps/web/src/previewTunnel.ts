import type { EnvironmentId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/hostClassification";
import { toastManager } from "./components/ui/toast";
import { readLocalApi } from "./localApi";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { clientHostEnvironmentAtom } from "./state/clientHostEnvironment";

export function remotePreviewUrl(href: string, isClientHost: boolean): URL | null {
  if (isClientHost) return null;
  try {
    const url = new URL(href.startsWith("//") ? `${window.location.protocol}${href}` : href);
    return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname)
      ? url
      : null;
  } catch {
    return null;
  }
}

function previewUrlForEnvironment(href: string, environmentId: EnvironmentId | null): URL | null {
  return environmentId === null
    ? null
    : remotePreviewUrl(href, appAtomRegistry.get(clientHostEnvironmentAtom(environmentId)));
}

export function isRemotePreviewLink(href: string, environmentId: EnvironmentId | null): boolean {
  return previewUrlForEnvironment(href, environmentId) !== null;
}

export async function openEnvironmentLink(
  href: string,
  environmentId: EnvironmentId | null,
): Promise<void> {
  const url = previewUrlForEnvironment(href, environmentId);
  if (url !== null && environmentId !== null) {
    const bridge = window.desktopBridge;
    if (!bridge) throw new Error("这是另一台电脑上的本地服务，请在桌面端打开。");
    try {
      const port = await bridge.forwardPreviewPort(
        environmentId,
        Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      );
      url.hostname = "127.0.0.1";
      url.port = String(port);
      href = url.toString();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      const remotePort = url.port || (url.protocol === "https:" ? 443 : 80);
      if (message.includes("PREVIEW_TUNNEL_DISABLED")) {
        toastManager.add({
          type: "info",
          title: "远程本地服务预览未开启",
          description:
            "已按原地址在本机打开。要打开那台电脑上的服务，请在该电脑的设置中开启远程本地服务预览。",
        });
      } else if (!message.includes("PREVIEW_SHARES_LOOPBACK")) {
        throw new Error(
          /nothing listens on remote port \d+/i.test(message)
            ? `远程电脑没有端口 ${remotePort} 上运行的本地服务。`
            : message.includes("PREVIEW_PROBE_INCONCLUSIVE")
              ? "暂时无法确认远程电脑的连接方式，请稍后重试。"
              : "无法连接远程本地服务。请检查电脑连接后重试。",
          { cause },
        );
      }
    }
  }
  const api = readLocalApi();
  if (!api) throw new Error("无法打开链接。");
  await api.shell.openExternal(href);
}
