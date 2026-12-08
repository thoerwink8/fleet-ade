// @effect-diagnostics nodeBuiltinImport:off -- Tests exercise the real loopback probe and HTTP upgrade bridge.
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it, vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import {
  PREVIEW_PROBE_INCONCLUSIVE,
  PREVIEW_SHARES_LOOPBACK,
  PREVIEW_TUNNEL_DISABLED,
  PreviewPortForward,
  procAddress,
} from "./PreviewPortForward.ts";

function makeForwarding(
  requestAccess: () => Promise<string | null>,
  options: Partial<ConstructorParameters<typeof PreviewPortForward>[0]> = {},
): PreviewPortForward {
  return new PreviewPortForward({
    platform: HostProcess.Platform.defaultValue(),
    userId: HostProcess.UserId.defaultValue(),
    requestAccess,
    ...options,
  });
}

// Upgrade 1 is the loopback probe (refused like a real remote machine); 2 is the existence check.
async function startTunnel(options: { readonly disabledFrom?: number } = {}) {
  const server = NodeHttp.createServer();
  const wsServer = new NodeWS.WebSocketServer({ noServer: true });
  let upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    upgrades++;
    if (upgrades === 1) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nx-t3-tunnel-port-refused: 1\r\n\r\n");
      return;
    }
    if (options.disabledFrom !== undefined && upgrades >= options.disabledFrom) {
      socket.end("HTTP/1.1 403 Forbidden\r\nx-t3-tunnel-disabled: 1\r\n\r\n");
      return;
    }
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      ws.on("message", (data) => ws.send(data as Buffer));
    });
  });
  const ready = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return {
    url: `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
    close: () => {
      wsServer.close();
      server.close();
    },
  };
}

function echoOnce(port: number): Promise<string> {
  const data = Promise.withResolvers<Buffer>();
  const socket = NodeNet.connect(port, "127.0.0.1", () => socket.write("hello"));
  socket.once("data", (chunk: Buffer) => {
    socket.destroy();
    data.resolve(chunk);
  });
  socket.once("error", data.reject);
  return data.promise.then((chunk) => chunk.toString());
}

function connectResult(port: number): Promise<"connected" | "refused" | "dropped"> {
  const result = Promise.withResolvers<"connected" | "refused" | "dropped">();
  const socket = NodeNet.connect(port, "127.0.0.1");
  socket.once("error", (error: NodeJS.ErrnoException) =>
    result.resolve(error.code === "ECONNREFUSED" ? "refused" : "dropped"),
  );
  socket.once("close", () => result.resolve("dropped"));
  socket.once("connect", () => {
    socket.write("x");
  });
  socket.once("data", () => {
    socket.destroy();
    result.resolve("connected");
  });
  return result.promise;
}

it("rejects forwarding into the same machine's loopback", async () => {
  const ready = Promise.withResolvers<void>();
  const endpoint = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 }, () =>
    ready.resolve(),
  );
  endpoint.on("connection", (ws, request) => {
    const port = Number(new URL(request.url ?? "", "http://localhost").searchParams.get("port"));
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("error", () => ws.terminate());
    ws.on("error", () => socket.destroy());
    ws.on("message", (data) => socket.write(data as Buffer));
    ws.on("close", () => socket.destroy());
  });
  await ready.promise;
  const address = endpoint.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(PREVIEW_SHARES_LOOPBACK);
  } finally {
    forwarding.close();
    endpoint.close();
  }
});

it("rejects unavailable tunnel access and invalid ports", async () => {
  const forwarding = makeForwarding(async () => null);
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow("unavailable");
    await expect(forwarding.forward("remote", 0)).rejects.toThrow("Invalid");
  } finally {
    forwarding.close();
  }
});

it("bridges a local connection and closes it with the forward", async () => {
  const server = NodeHttp.createServer();
  const wsServer = new NodeWS.WebSocketServer({ noServer: true });
  let requests = 0;
  server.on("upgrade", (request, socket, head) => {
    requests++;
    if (requests === 1) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nx-t3-tunnel-port-refused: 1\r\n\r\n");
      return;
    }
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      ws.on("message", (data) => ws.send(data as Buffer));
    });
  });
  const ready = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    const port = await forwarding.forward("remote", 3000);
    expect(await forwarding.forward("remote", 3000)).toBe(port);
    const data = Promise.withResolvers<Buffer>();
    const socket = NodeNet.connect(port, "127.0.0.1", () => socket.write("hello"));
    socket.once("data", data.resolve);
    socket.once("error", data.reject);
    expect((await data.promise).toString()).toBe("hello");
    const closed = Promise.withResolvers<void>();
    socket.once("close", () => closed.resolve());
    forwarding.closeEnvironment("remote");
    await closed.promise;
  } finally {
    forwarding.close();
    wsServer.close();
    server.close();
  }
});

it("rejects before forwarding when nothing listens remotely", async () => {
  const server = NodeHttp.createServer();
  server.on("upgrade", (_request, socket) =>
    socket.end("HTTP/1.1 502 Bad Gateway\r\nx-t3-tunnel-port-refused: 1\r\n\r\n"),
  );
  const ready = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(
      "Nothing listens on remote port 3000",
    );
  } finally {
    forwarding.close();
    server.close();
  }
});

it("converts procfs-style addresses and ignores non-IPv4 input", () => {
  expect(procAddress("127.0.0.1", 3000)).toEqual([
    "0100007F:0BB8",
    "0000000000000000FFFF00000100007F:0BB8",
  ]);
  expect(procAddress("::ffff:10.0.0.2", 80)).toEqual([
    "0200000A:0050",
    "0000000000000000FFFF00000200000A:0050",
  ]);
  expect(procAddress("::1", 80)).toEqual([]);
  expect(procAddress("300.0.0.1", 80)).toEqual([]);
});

it("reports a disabled tunnel apart from a shared loopback", async () => {
  const server = NodeHttp.createServer();
  server.on("upgrade", (_request, socket) =>
    socket.end("HTTP/1.1 403 Forbidden\r\nx-t3-tunnel-disabled: 1\r\n\r\n"),
  );
  const ready = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(PREVIEW_TUNNEL_DISABLED);
  } finally {
    forwarding.close();
    server.close();
  }
});

it("listens only on the IPv4 loopback address", async () => {
  const tunnel = await startTunnel();
  const forwarding = makeForwarding(async () => tunnel.url);
  try {
    await forwarding.forward("remote", 3000);
    expect(forwarding.listenAddress("remote", 3000)).toBe("127.0.0.1");
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("closes an idle forward once its connections are gone", async () => {
  const tunnel = await startTunnel();
  const scheduled: Array<{ callback: () => void; cancelled: boolean }> = [];
  const forwarding = makeForwarding(async () => tunnel.url, {
    scheduleIdle: (callback) => {
      const entry = { callback, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });
  try {
    const port = await forwarding.forward("remote", 3000);
    expect(scheduled).toHaveLength(1);
    expect(await echoOnce(port)).toBe("hello");
    expect(scheduled[0]?.cancelled).toBe(true);
    await vi.waitFor(() => expect(scheduled).toHaveLength(2));
    scheduled[1]?.callback();
    expect(await connectResult(port)).toBe("refused");
    expect(forwarding.listenAddress("remote", 3000)).toBeUndefined();
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("drops the forward when a later dial learns the tunnel was turned off", async () => {
  const tunnel = await startTunnel({ disabledFrom: 3 });
  const forwarding = makeForwarding(async () => tunnel.url);
  try {
    const port = await forwarding.forward("remote", 3000);
    expect(await connectResult(port)).toBe("dropped");
    await vi.waitFor(() => expect(forwarding.listenAddress("remote", 3000)).toBeUndefined());
    expect(await connectResult(port)).toBe("refused");
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("refuses forwards and connections beyond the limits", async () => {
  const tunnel = await startTunnel();
  const forwarding = makeForwarding(async () => tunnel.url, {
    maxForwards: 1,
    maxConnections: 1,
  });
  try {
    const port = await forwarding.forward("remote", 3000);
    await expect(forwarding.forward("remote", 3001)).rejects.toThrow("Too many preview forwards");
    const held = NodeNet.connect(port, "127.0.0.1", () => held.write("hello"));
    await new Promise<void>((resolve) => held.once("data", () => resolve()));
    expect(await connectResult(port)).toBe("dropped");
    held.destroy();
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("abandons a forward whose environment closed while it was starting", async () => {
  const tunnel = await startTunnel();
  const release = Promise.withResolvers<void>();
  const forwarding = makeForwarding(async () => {
    await release.promise;
    return tunnel.url;
  });
  try {
    const pending = forwarding.forward("remote", 3000);
    forwarding.closeEnvironment("remote");
    release.resolve();
    await expect(pending).rejects.toThrow("Preview forwarding closed");
    expect(forwarding.listenAddress("remote", 3000)).toBeUndefined();
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

type Behavior = "refuse" | "unexpected" | "close" | "silent" | "echo";

// Upgrade N follows behaviors[N - 1] (the last one repeats). The loopback probe consumes the first
// upgrades; the existence check after a successful probe is the next one.
async function startScripted(behaviors: ReadonlyArray<Behavior>) {
  const server = NodeHttp.createServer();
  const wsServer = new NodeWS.WebSocketServer({ noServer: true });
  let upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    const behavior = behaviors[Math.min(upgrades, behaviors.length - 1)];
    upgrades++;
    if (behavior === "refuse") {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nx-t3-tunnel-port-refused: 1\r\n\r\n");
      return;
    }
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      ws.on("error", () => {});
      if (behavior === "unexpected") ws.once("message", () => ws.send("unexpected"));
      if (behavior === "close") ws.once("message", () => ws.close());
      if (behavior === "echo") ws.on("message", (data) => ws.send(data as Buffer));
    });
  });
  const ready = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return {
    url: `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
    upgrades: () => upgrades,
    close: () => {
      wsServer.close();
      server.close();
    },
  };
}

it("retries the probe on a new port when unexpected data interrupts the first one", async () => {
  const tunnel = await startScripted(["unexpected", "refuse", "echo"]);
  const forwarding = makeForwarding(async () => tunnel.url);
  try {
    const port = await forwarding.forward("remote", 3000);
    expect(forwarding.listenAddress("remote", 3000)).toBe("127.0.0.1");
    expect(port).toBeGreaterThan(0);
    expect(tunnel.upgrades()).toBe(3);
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("retries the probe on a new port when the first probe tunnel closes early", async () => {
  const tunnel = await startScripted(["close", "refuse", "echo"]);
  const forwarding = makeForwarding(async () => tunnel.url);
  try {
    await forwarding.forward("remote", 3000);
    expect(tunnel.upgrades()).toBe(3);
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("retries when a remote that accepted the probe stays silent, without a real wait", async () => {
  const tunnel = await startScripted(["silent", "refuse", "echo"]);
  const waits: Array<{ callback: () => void; ms: number }> = [];
  const forwarding = makeForwarding(async () => tunnel.url, {
    scheduleProbeWait: (callback, ms) => {
      waits.push({ callback, ms });
      return () => {};
    },
  });
  try {
    const pending = forwarding.forward("remote", 3000);
    await vi.waitFor(() => expect(waits).toHaveLength(1));
    expect(waits[0]?.ms).toBe(2_000);
    waits[0]?.callback();
    await pending;
    expect(tunnel.upgrades()).toBe(3);
  } finally {
    forwarding.close();
    tunnel.close();
  }
});

it("still reports a shared loopback when the nonce reaches the local probe port", async () => {
  const ready = Promise.withResolvers<void>();
  const endpoint = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 }, () =>
    ready.resolve(),
  );
  let connections = 0;
  endpoint.on("connection", (ws, request) => {
    connections++;
    const port = Number(new URL(request.url ?? "", "http://localhost").searchParams.get("port"));
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("error", () => ws.terminate());
    ws.on("error", () => socket.destroy());
    ws.on("message", (data) => socket.write(data as Buffer));
    ws.on("close", () => socket.destroy());
  });
  await ready.promise;
  const address = endpoint.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(PREVIEW_SHARES_LOOPBACK);
    expect(connections).toBe(1);
  } finally {
    forwarding.close();
    endpoint.close();
  }
});

it("gives a dedicated error after three unclear probes and does not retry forever", async () => {
  const tunnel = await startScripted(["unexpected"]);
  const forwarding = makeForwarding(async () => tunnel.url);
  try {
    const error = await forwarding.forward("remote", 3000).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(PREVIEW_PROBE_INCONCLUSIVE);
    expect((error as Error).message).not.toContain(PREVIEW_SHARES_LOOPBACK);
    expect(tunnel.upgrades()).toBe(3);
    expect(forwarding.listenAddress("remote", 3000)).toBeUndefined();
  } finally {
    forwarding.close();
    tunnel.close();
  }
});
