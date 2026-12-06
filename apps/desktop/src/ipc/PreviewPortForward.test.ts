// @effect-diagnostics nodeBuiltinImport:off -- Tests exercise the real loopback probe and HTTP upgrade bridge.
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { PreviewPortForward } from "./PreviewPortForward.ts";

function makeForwarding(requestAccess: () => Promise<string | null>): PreviewPortForward {
  return new PreviewPortForward({
    platform: HostProcess.Platform.defaultValue(),
    userId: HostProcess.UserId.defaultValue(),
    requestAccess,
  });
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
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow("shares this machine");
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

it("rejects forwarding when the probe tunnel returns unexpected data", async () => {
  const ready = Promise.withResolvers<void>();
  const endpoint = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 }, () =>
    ready.resolve(),
  );
  endpoint.on("connection", (ws) => {
    ws.once("message", () => ws.send("unexpected"));
  });
  await ready.promise;
  const address = endpoint.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(
      "Probe tunnel returned unexpected data",
    );
  } finally {
    forwarding.close();
    endpoint.close();
  }
});

it("rejects forwarding when the probe tunnel closes before verification", async () => {
  const ready = Promise.withResolvers<void>();
  const endpoint = new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 }, () =>
    ready.resolve(),
  );
  endpoint.on("connection", (ws) => {
    ws.once("message", () => ws.close());
  });
  await ready.promise;
  const address = endpoint.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const forwarding = makeForwarding(
    async () => `ws://127.0.0.1:${address.port}/api/preview/tunnel?wsTicket=test`,
  );
  try {
    await expect(forwarding.forward("remote", 3000)).rejects.toThrow(
      "Probe tunnel closed before verification",
    );
  } finally {
    forwarding.close();
    endpoint.close();
  }
});
