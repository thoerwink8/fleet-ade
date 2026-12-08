import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ isLocal: false, openExternal: vi.fn(), toast: vi.fn() }));
vi.mock("./components/ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("./rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => state.isLocal } }));
vi.mock("./state/clientHostEnvironment", () => ({ clientHostEnvironmentAtom: () => null }));
vi.mock("./localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal: state.openExternal } }),
}));

import { openEnvironmentLink, remotePreviewUrl } from "./previewTunnel";

afterEach(() => {
  vi.unstubAllGlobals();
  state.openExternal.mockReset();
  state.toast.mockReset();
  state.isLocal = false;
});

describe("remote preview links", () => {
  it("recognizes remote loopback HTTP URLs without changing their components", () => {
    for (const host of ["localhost", "127.0.0.2", "[::1]", "0.0.0.0"]) {
      const href = `https://${host}:3000/path?a=1#section`;
      expect(remotePreviewUrl(href, false)?.href).toBe(href);
      expect(remotePreviewUrl(href, true)).toBeNull();
    }
    expect(remotePreviewUrl("https://example.com:3000/path", false)).toBeNull();
    expect(remotePreviewUrl("file:///tmp/file", false)).toBeNull();
  });

  it("forwards the remote port and opens the rewritten URL, but leaves local and public URLs alone", async () => {
    const forwardPreviewPort = vi.fn().mockResolvedValue(43123);
    vi.stubGlobal("window", { desktopBridge: { forwardPreviewPort } });
    const environmentId = EnvironmentId.make("remote");
    await openEnvironmentLink("https://localhost:3000/path?a=1#section", environmentId);
    expect(forwardPreviewPort).toHaveBeenCalledWith(environmentId, 3000);
    expect(state.openExternal).toHaveBeenCalledWith("https://127.0.0.1:43123/path?a=1#section");
    await openEnvironmentLink("http://example.com/", environmentId);
    state.isLocal = true;
    await openEnvironmentLink("http://localhost:3000/", environmentId);
    expect(forwardPreviewPort).toHaveBeenCalledTimes(1);
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:3000/");
  });

  it("keeps opening the original address when the tunnel is off or the computer shares this loopback", async () => {
    const environmentId = EnvironmentId.make("remote");
    const forwardWith = (message: string) =>
      vi.stubGlobal("window", {
        desktopBridge: { forwardPreviewPort: vi.fn().mockRejectedValue(new Error(message)) },
      });
    // Electron wraps a handler's error message like this before it reaches the renderer.
    forwardWith(
      "Error invoking remote method 'desktop:forward-preview-port': PreviewForwardError: PREVIEW_TUNNEL_DISABLED",
    );
    await openEnvironmentLink("http://localhost:3000/a", environmentId);
    expect(state.openExternal).toHaveBeenLastCalledWith("http://localhost:3000/a");
    expect(state.toast).toHaveBeenCalledTimes(1);
    forwardWith(
      "Error invoking remote method 'desktop:forward-preview-port': PreviewForwardError: PREVIEW_SHARES_LOOPBACK: environment shares this machine's loopback",
    );
    await openEnvironmentLink("http://localhost:3000/b", environmentId);
    expect(state.openExternal).toHaveBeenLastCalledWith("http://localhost:3000/b");
    expect(state.toast).toHaveBeenCalledTimes(1);
  });

  it("does not open a remote loopback URL when desktop is unavailable or forwarding fails", async () => {
    const environmentId = EnvironmentId.make("remote");
    vi.stubGlobal("window", {});
    await expect(openEnvironmentLink("http://localhost:3000/", environmentId)).rejects.toThrow(
      "桌面端",
    );
    vi.stubGlobal("window", {
      desktopBridge: { forwardPreviewPort: vi.fn().mockRejectedValue(new Error("disconnected")) },
    });
    await expect(openEnvironmentLink("http://localhost:3000/", environmentId)).rejects.toThrow(
      "无法连接远程本地服务",
    );
    vi.stubGlobal("window", {
      desktopBridge: {
        forwardPreviewPort: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'desktop:forward-preview-port': PreviewForwardError: Nothing listens on remote port 3000",
            ),
          ),
      },
    });
    await expect(openEnvironmentLink("http://localhost:3000/", environmentId)).rejects.toThrow(
      "没有端口 3000",
    );
    vi.stubGlobal("window", {
      desktopBridge: {
        forwardPreviewPort: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'desktop:forward-preview-port': PreviewForwardError: PREVIEW_PROBE_INCONCLUSIVE: could not tell whether the environment shares this machine's loopback",
            ),
          ),
      },
    });
    await expect(openEnvironmentLink("http://localhost:3000/", environmentId)).rejects.toThrow(
      "暂时无法确认远程电脑的连接方式",
    );
    expect(state.openExternal).not.toHaveBeenCalled();
  });
});
