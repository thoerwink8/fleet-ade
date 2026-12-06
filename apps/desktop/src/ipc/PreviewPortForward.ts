// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- The loopback probe and socket bridge own raw Node deadlines and synchronous crypto outside the Effect runtime.
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";

// Based on t3code's LoopbackTunnel (MIT), https://github.com/pingdotgg/t3code/pull/39393.
const MAX_CONNECTIONS = 64;
const MAX_FORWARDS = 32;
const TIMEOUT = 10_000;

function procAddress(address: string, port: number): string[] {
  const octets = address
    .replace(/^::ffff:/i, "")
    .split(".")
    .map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return [];
  const ip = octets
    .toReversed()
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const suffix = `:${port.toString(16).padStart(4, "0").toUpperCase()}`;
  return [ip + suffix, `0000000000000000FFFF0000${ip}${suffix}`];
}

async function sameUser(
  socket: NodeNet.Socket,
  platform: NodeJS.Platform,
  userId: number | undefined,
): Promise<boolean> {
  if (platform !== "linux") return true;
  if (
    !socket.remoteAddress ||
    !socket.remotePort ||
    !socket.localAddress ||
    !socket.localPort ||
    userId === undefined
  )
    return false;
  const clients = procAddress(socket.remoteAddress, socket.remotePort);
  const listeners = procAddress(socket.localAddress, socket.localPort);
  const tables = await Promise.all(
    ["/proc/net/tcp", "/proc/net/tcp6"].map((path) =>
      NodeFSP.readFile(path, "utf8").catch(() => ""),
    ),
  );
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local, remote, , , , , uid] = line.trim().split(/\s+/);
    if (
      local &&
      remote &&
      clients.includes(local.toUpperCase()) &&
      listeners.includes(remote.toUpperCase())
    )
      return Number(uid) === userId;
  }
  return false;
}

function dial(url: string, port: number): Promise<NodeWS.WebSocket> {
  const target = new URL(url);
  if (
    (target.protocol !== "ws:" && target.protocol !== "wss:") ||
    target.pathname !== "/api/preview/tunnel" ||
    target.username ||
    target.password
  )
    throw new Error("Invalid preview tunnel URL");
  target.searchParams.set("port", String(port));
  const { promise, resolve, reject } = Promise.withResolvers<NodeWS.WebSocket>();
  const ws = new NodeWS.WebSocket(target, { handshakeTimeout: TIMEOUT, maxPayload: 1024 * 1024 });
  ws.on("error", () => {});
  ws.once("error", reject);
  ws.once("unexpected-response", (_req, response) => {
    const refused = response.headers["x-t3-tunnel-port-refused"] !== undefined;
    reject(new Error(refused ? "PORT_REFUSED" : "Tunnel connection rejected"));
    ws.terminate();
  });
  ws.once("open", () => resolve(ws));
  return promise;
}

export class PreviewPortForward {
  private readonly generations = new Map<string, number>();
  private readonly forwards = new Map<
    string,
    { server: NodeNet.Server; sockets: Set<NodeNet.Socket>; port: number }
  >();
  private readonly starting = new Map<string, Promise<number>>();
  private readonly requestAccess: (environmentId: string) => Promise<string | null>;
  private readonly platform: NodeJS.Platform;
  private readonly userId: number | undefined;
  private closed = false;

  constructor(input: {
    readonly platform: NodeJS.Platform;
    readonly userId: number | undefined;
    readonly requestAccess: (environmentId: string) => Promise<string | null>;
  }) {
    this.platform = input.platform;
    this.userId = input.userId;
    this.requestAccess = input.requestAccess;
  }

  private async probe(environmentId: string): Promise<void> {
    const nonce = NodeCrypto.randomBytes(32);
    const probe = NodeNet.createServer();
    const arrival = Promise.withResolvers<void>();
    const sockets = new Set<NodeNet.Socket>();
    probe.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let data = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        data = Buffer.concat([data, chunk]);
        if (data.length >= nonce.length) {
          if (data.subarray(0, nonce.length).equals(nonce)) arrival.resolve();
          socket.destroy();
        }
      });
      socket.on("error", () => {});
    });
    const listening = Promise.withResolvers<void>();
    probe.once("error", listening.reject).listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    try {
      const address = probe.address();
      if (!address || typeof address === "string") throw new Error("Probe unavailable");
      const url = await this.requestAccess(environmentId);
      if (!url) throw new Error("Environment unavailable");
      let ws: NodeWS.WebSocket;
      try {
        ws = await dial(url, address.port);
      } catch (error) {
        if (error instanceof Error && error.message === "PORT_REFUSED") return;
        throw error;
      }
      try {
        const result = Promise.withResolvers<void>();
        const timer = setTimeout(() => result.reject(new Error("Probe timed out")), TIMEOUT);
        void arrival.promise.then(() => {
          clearTimeout(timer);
          result.resolve();
        });
        ws.once("message", () => {
          clearTimeout(timer);
          result.reject(new Error("Probe tunnel returned unexpected data"));
        });
        ws.once("close", () => {
          clearTimeout(timer);
          result.reject(new Error("Probe tunnel closed before verification"));
        });
        ws.send(nonce, (error) => {
          if (error) {
            clearTimeout(timer);
            result.reject(error);
          }
        });
        await result.promise;
        throw new Error("Environment shares this machine's loopback");
      } finally {
        ws.terminate();
      }
    } finally {
      probe.close();
      for (const socket of sockets) socket.destroy();
    }
  }

  forward(environmentId: string, remotePort: number): Promise<number> {
    if (
      this.closed ||
      !environmentId ||
      !Number.isInteger(remotePort) ||
      remotePort < 1 ||
      remotePort > 65535
    )
      return Promise.reject(new Error("Invalid preview forward"));
    const key = JSON.stringify([environmentId, remotePort]);
    const existing = this.forwards.get(key);
    if (existing) return Promise.resolve(existing.port);
    const pending = this.starting.get(key);
    if (pending) return pending;
    if (this.forwards.size + this.starting.size >= MAX_FORWARDS)
      return Promise.reject(new Error("Too many preview forwards"));
    const generation = this.generations.get(environmentId) ?? 0;
    const start = (async () => {
      await this.probe(environmentId);
      try {
        const url = await this.requestAccess(environmentId);
        if (!url) throw new Error("Environment unavailable");
        const target = await dial(url, remotePort);
        target.terminate();
      } catch (error) {
        if (error instanceof Error && error.message === "PORT_REFUSED")
          throw new Error(`Nothing listens on remote port ${remotePort}`, { cause: error });
        throw error;
      }
      if (this.closed || (this.generations.get(environmentId) ?? 0) !== generation)
        throw new Error("Preview forwarding closed");
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeNet.createServer({ pauseOnConnect: true }, (socket) => {
        if (sockets.size >= MAX_CONNECTIONS) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        void (async () => {
          if (!(await sameUser(socket, this.platform, this.userId)) || socket.destroyed)
            return socket.destroy();
          const url = await this.requestAccess(environmentId);
          if (!url) {
            server.close();
            this.forwards.delete(key);
            for (const active of sockets) active.destroy();
            return;
          }
          if (socket.destroyed) return;
          const ws = await dial(url, remotePort);
          if (socket.destroyed) return ws.terminate();
          const stream = NodeWS.createWebSocketStream(ws, { highWaterMark: 64 * 1024 });
          stream.on("error", () => socket.destroy());
          stream.on("close", () => socket.destroy());
          socket.once("close", () => {
            stream.destroy();
            ws.terminate();
          });
          socket.pipe(stream);
          stream.pipe(socket);
          socket.resume();
        })().catch(() => socket.destroy());
      });
      const listening = Promise.withResolvers<void>();
      server.once("error", listening.reject).listen(0, "127.0.0.1", () => listening.resolve());
      await listening.promise;
      if (this.closed || (this.generations.get(environmentId) ?? 0) !== generation) {
        server.close();
        throw new Error("Preview forwarding closed");
      }
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        throw new Error("Forward unavailable");
      }
      this.forwards.set(key, { server, sockets, port: address.port });
      return address.port;
    })().finally(() => this.starting.delete(key));
    this.starting.set(key, start);
    return start;
  }
  closeEnvironment(environmentId: string): void {
    this.generations.set(environmentId, (this.generations.get(environmentId) ?? 0) + 1);
    for (const [key, forward] of this.forwards) {
      if (JSON.parse(key)[0] !== environmentId) continue;
      this.forwards.delete(key);
      forward.server.close();
      for (const socket of forward.sockets) socket.destroy();
    }
  }

  close(): void {
    this.closed = true;
    for (const { server, sockets } of this.forwards.values()) {
      server.close();
      for (const socket of sockets) socket.destroy();
    }
    this.forwards.clear();
  }
}

export function previewRequestId(): string {
  return NodeCrypto.randomUUID();
}
