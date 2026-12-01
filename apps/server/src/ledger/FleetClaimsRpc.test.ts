import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  FleetClaimClaimResult,
  FleetClaimHeartbeatResult,
  FleetClaimLeaseResult,
  FleetClaimStatusResult,
  FleetTermExchangeResult,
  FleetTermHandoverResult,
  type FleetClaimClaimInput,
  type FleetClaimHeartbeatInput,
  type FleetClaimLeaseInput,
  type FleetClaimStatusInput,
  type FleetTermExchangeInput,
  type FleetTermHandoverInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { descriptorOf, linkTo, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as CoordinatorTerm from "./coordinatorTerm.ts";
import * as FleetCoordinator from "./FleetCoordinator.ts";
import * as FleetCoordinatorSessions from "./FleetCoordinatorSessions.ts";
import * as FleetClaims from "./FleetClaims.ts";

const coordinator = descriptorOf("coordinator", "Coordinator");
const nodeA = descriptorOf("node-a", "Node A");
const nodeB = descriptorOf("node-b", "Node B");
const nodeC = descriptorOf("node-c", "Node C");
const nodeE = descriptorOf("node-e", "Node E");
const limits = { runtimeMode: "auto" as const, interactionMode: "default" as const };

const claimsLayer = (filename = ":memory:", fleetId?: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT OR IGNORE INTO repos (owner, name) VALUES ('example', 'one'), ('other', 'repo')`;
    }),
  ).pipe(Layer.provideMerge(FleetClaims.layerForTest(filename, fleetId)));

const claim = (client: PeerMcpClient.PeerMcpClient["Service"], input: FleetClaimClaimInput) =>
  client.call({
    environmentId: coordinator.environmentId,
    tool: "fleet_claim",
    arguments: input,
    limits,
    success: FleetClaimClaimResult,
  });

const renew = (client: PeerMcpClient.PeerMcpClient["Service"], input: FleetClaimLeaseInput) =>
  client.call({
    environmentId: coordinator.environmentId,
    tool: "fleet_renew",
    arguments: input,
    limits,
    success: FleetClaimLeaseResult,
  });

const release = (client: PeerMcpClient.PeerMcpClient["Service"], input: FleetClaimLeaseInput) =>
  client.call({
    environmentId: coordinator.environmentId,
    tool: "fleet_release",
    arguments: input,
    limits,
    success: FleetClaimLeaseResult,
  });

const heartbeat = (
  client: PeerMcpClient.PeerMcpClient["Service"],
  input: FleetClaimHeartbeatInput,
) =>
  client.call({
    environmentId: coordinator.environmentId,
    tool: "fleet_heartbeat",
    arguments: input,
    limits,
    success: FleetClaimHeartbeatResult,
  });

const claimInput = (repo: string, taskId: string, idempotencyKey: string) => ({
  repo,
  issue: 7,
  taskId,
  idempotencyKey,
});

const serveApart = (descriptor: typeof coordinator, claims = claimsLayer()) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claims))).pipe(
        Effect.provideContext(server),
      ),
    ),
  );

const exchange = (
  client: PeerMcpClient.PeerMcpClient["Service"],
  environmentId: typeof nodeA.environmentId,
  input: FleetTermExchangeInput,
) =>
  client.call({
    environmentId,
    tool: "fleet_term_exchange",
    arguments: input,
    limits,
    success: FleetTermExchangeResult,
  });

const writeTerm = (filename: string, term: number, coordinatorId: string) =>
  Effect.gen(function* () {
    const context = yield* CoordinatorTerm.layer.pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename })),
      Layer.build,
    );
    return yield* Context.get(context, CoordinatorTerm.CoordinatorTerm).observe(
      CoordinatorTerm.FLEET_TERM_KEY,
      term,
      coordinatorId,
    );
  });

const readTerm = (filename: string) =>
  Effect.gen(function* () {
    const context = yield* CoordinatorTerm.layer.pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename })),
      Layer.build,
    );
    return yield* Context.get(context, CoordinatorTerm.CoordinatorTerm).read(
      CoordinatorTerm.FLEET_TERM_KEY,
    );
  });

/** Applies one exchange's reply on the caller's own ledger, as its exchange loop will. */
const applyReply = (filename: string, reply: FleetTermExchangeResult) =>
  reply.coordinatorId === null || reply.term === 0
    ? Effect.void
    : writeTerm(filename, reply.term, reply.coordinatorId);

it.effect("两台互连环境通过真实 RPC 共享协调者租约并使用签名会话身份", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* servePeer(
        coordinator,
        McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer())),
      );
      const a = yield* serveApart(nodeA);
      const b = yield* serveApart(nodeB);
      const aClient = a.client;
      const bClient = b.client;
      // The executor first authenticates to the coordinator. The reciprocal
      // link can then prove the coordinator's identity over that existing link.
      yield* linkTo(a.links, peer);
      const initialClaim = yield* claim(
        aClient,
        claimInput("example/one", "initial", "initial-unidentified"),
      ).pipe(Effect.flip);
      expect(initialClaim.code).toBe("orchestration_error");
      yield* linkTo(peer.links, a);
      const reciprocalClaim = yield* peer.client.call({
        environmentId: nodeA.environmentId,
        tool: "fleet_claim",
        arguments: claimInput("example/one", "reciprocal", "coordinator-claim"),
        limits,
        success: FleetClaimClaimResult,
      });
      expect(reciprocalClaim.claim?.holderEnvironment).toBe(coordinator.environmentId);
      // An unrelated hinted link has no authenticated return path and is not identified.
      yield* linkTo(b.links, a);
      const unrelatedClaim = yield* bClient
        .call({
          environmentId: nodeA.environmentId,
          tool: "fleet_claim",
          arguments: claimInput("example/one", "unrelated", "unidentified-claim"),
          limits,
          success: FleetClaimClaimResult,
        })
        .pipe(Effect.flip);
      expect(unrelatedClaim.code).toBe("orchestration_error");
      yield* linkTo(b.links, peer);
      yield* linkTo(peer.links, b);

      const held = yield* claim(aClient, claimInput("example/one", "root", "a-root"));
      expect(held.outcome).toBe("claimed");
      expect(held.claim?.holder).not.toBe("node-a");
      expect(held.claim?.holderEnvironment).toBe("node-a");
      // Re-pairing replaces the inbound session, but not the environment owning the lease.
      const originalSession = held.claim!.holder;
      yield* linkTo(a.links, peer);
      const relinked = (yield* peer.linkedSessions).find(
        (session) => session.sessionId !== originalSession,
      );
      expect(relinked).toBeDefined();
      const afterRelink = yield* heartbeat(aClient, {
        sequence: 1,
        leases: [
          {
            repo: "example/one",
            issue: 7,
            taskId: "root",
            attempt: held.claim!.attempt,
            fencing: held.claim!.fencing,
          },
        ],
      });
      expect(afterRelink.results[0]?.outcome).toBe("renewed");
      expect(afterRelink.results[0]?.claim?.holderEnvironment).toBe("node-a");
      expect((yield* claim(bClient, claimInput("example/one", "root", "b-root"))).outcome).toBe(
        "already-held",
      );
      const child = yield* claim(bClient, claimInput("example/one", "child-1", "b-child"));
      expect(child.outcome).toBe("claimed");
      expect(child.claim?.holderEnvironment).toBe("node-b");
      expect(child.claim?.holder).not.toBe(held.claim?.holder);
      expect((yield* claim(bClient, claimInput("other/repo", "root", "b-other"))).outcome).toBe(
        "claimed",
      );

      expect(
        (yield* release(aClient, {
          ...claimInput("example/one", "root", "a-release"),
          attempt: held.claim!.attempt,
          fencing: held.claim!.fencing,
        })).outcome,
      ).toBe("released");
      expect(
        (yield* claim(bClient, claimInput("example/one", "root", "b-root-2"))).claim?.attempt,
      ).toBe(2);

      const beat = yield* heartbeat(aClient, {
        sequence: 1,
        leases: [
          {
            repo: "example/one",
            issue: 7,
            taskId: "child-1",
            attempt: child.claim!.attempt,
            fencing: child.claim!.fencing,
          },
          {
            repo: "example/one",
            issue: 7,
            taskId: "released-root",
            attempt: 2,
            fencing: "2",
          },
        ],
      });
      expect(beat.results.map((item) => item.outcome)).toEqual(["not-owned", "not-claimed"]);
      const own = yield* heartbeat(bClient, {
        sequence: 1,
        leases: [
          {
            repo: "example/one",
            issue: 7,
            taskId: "child-1",
            attempt: child.claim!.attempt,
            fencing: child.claim!.fencing,
          },
        ],
      });
      expect(own.results[0]?.outcome).toBe("renewed");
      expect(own.results[0]?.claim?.holderEnvironment).toBe("node-b");

      const peerSession = (yield* peer.linkedSessions).find(
        (session) => session.sessionId === child.claim?.holder,
      );
      expect(peerSession).toBeDefined();
      yield* peer.auth.revokeSession(peerSession!.sessionId);
      const denied = yield* claim(
        bClient,
        claimInput("example/one", "child-2", "after-session-invalidation"),
      ).pipe(Effect.flip);
      expect(denied.code).toBe("capability_denied");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("协调者按服务端时钟判定过期租约的心跳", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* servePeer(
        coordinator,
        McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer())),
      );
      const a = yield* serveApart(nodeA);
      yield* linkTo(a.links, peer);
      yield* linkTo(peer.links, a);
      const aClient = a.client;

      const held = yield* claim(aClient, claimInput("example/one", "root", "a-root"));
      expect(held.outcome).toBe("claimed");
      yield* TestClock.adjust("91 seconds");
      const late = yield* heartbeat(aClient, {
        sequence: 1,
        leases: [
          {
            repo: "example/one",
            issue: 7,
            taskId: "root",
            attempt: held.claim!.attempt,
            fencing: held.claim!.fencing,
          },
        ],
      });
      expect(late.results[0]?.outcome).toBe("expired");
      const taken = yield* claim(aClient, claimInput("example/one", "root", "a-root-2"));
      expect(taken.outcome).toBe("claimed");
      expect(taken.claim?.attempt).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("协调者换成别的机器后远程调用解出拒绝码和提示，交回后恢复写入", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-claims-rpc-" });
      const fileClaims = claimsLayer(path.join(directory, "ledger.sqlite"));
      const peer = yield* servePeer(
        coordinator,
        McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(fileClaims)),
      );
      const a = yield* serveApart(nodeA);
      yield* linkTo(a.links, peer);
      yield* linkTo(peer.links, a);
      const aClient = a.client;

      const held = yield* claim(aClient, claimInput("example/one", "root", "a-root"));
      expect(held.outcome).toBe("claimed");

      // The term table lives in the coordinator's file ledger, so a term write through a
      // second connection lands exactly where the coordinator reads it.
      yield* Effect.gen(function* () {
        const terms = yield* CoordinatorTerm.CoordinatorTerm;
        expect(
          (yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "node-a", 0, null))._tag,
        ).toBe("current");
      }).pipe(Effect.provide(fileClaims));

      const lease = {
        ...claimInput("example/one", "root", "a-renew"),
        attempt: held.claim!.attempt,
        fencing: held.claim!.fencing,
      };
      const deniedClaim = yield* claim(
        aClient,
        claimInput("example/one", "child-1", "a-child"),
      ).pipe(Effect.flip);
      expect(deniedClaim.code).toBe("orchestration_error");
      expect(deniedClaim.message).toContain("not the fleet coordinator");
      expect(deniedClaim.message).toContain("current coordinator only");
      const deniedRenew = yield* renew(aClient, lease).pipe(Effect.flip);
      expect(deniedRenew.code).toBe("orchestration_error");
      expect(deniedRenew.message).toContain("not the fleet coordinator");
      const deniedRelease = yield* release(aClient, lease).pipe(Effect.flip);
      expect(deniedRelease.code).toBe("orchestration_error");
      expect(deniedRelease.message).toContain("not the fleet coordinator");
      expect(deniedRelease.message).toContain("current coordinator only");
      const deniedHeartbeat = yield* heartbeat(aClient, {
        sequence: 1,
        leases: [
          {
            repo: "example/one",
            issue: 7,
            taskId: "root",
            attempt: held.claim!.attempt,
            fencing: held.claim!.fencing,
          },
        ],
      }).pipe(Effect.flip);
      expect(deniedHeartbeat.code).toBe("orchestration_error");
      expect(deniedHeartbeat.message).toContain("not the fleet coordinator");

      yield* Effect.gen(function* () {
        const terms = yield* CoordinatorTerm.CoordinatorTerm;
        expect(
          (yield* terms.handover(CoordinatorTerm.FLEET_TERM_KEY, "coordinator", 1, "node-a"))._tag,
        ).toBe("current");
      }).pipe(Effect.provide(fileClaims));

      expect((yield* renew(aClient, lease)).outcome).toBe("renewed");
      expect((yield* claim(aClient, claimInput("example/one", "child-1", "a-child"))).outcome).toBe(
        "claimed",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const tempLedger = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fleet-term-exchange-" });
  return path.join(directory, "ledger.sqlite");
});

const serveTerms = (descriptor: typeof nodeA, filename: string) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(
        descriptor,
        McpHttpServer.layerFleetCoordinatorToolkit.pipe(
          Layer.provide(FleetCoordinator.layerForTest(filename)),
          Layer.provide(FleetCoordinatorSessions.layerForTest),
        ),
      ).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("两台互连机器交换任期后收敛到较大的 (term, coordinatorId)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 7, "node-a"))._tag).toBe("current");
      expect((yield* writeTerm(bLedger, 8, "node-b"))._tag).toBe("current");
      const b = yield* serveTerms(nodeB, bLedger);
      const a = yield* serveApart(nodeA);
      yield* linkTo(a.links, b);
      yield* linkTo(b.links, a);

      const reply = yield* exchange(a.client, nodeB.environmentId, {
        term: 7,
        coordinatorId: nodeA.environmentId,
      });
      expect(reply).toEqual({ term: 8, coordinatorId: "node-b" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
      yield* applyReply(aLedger, reply);
      expect(yield* readTerm(aLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("呼叫方任期更大时被叫方当场采纳并回答新快照", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 9, "node-a"))._tag).toBe("current");
      expect((yield* writeTerm(bLedger, 8, "node-b"))._tag).toBe("current");
      const b = yield* serveTerms(nodeB, bLedger);
      const a = yield* serveApart(nodeA);
      yield* linkTo(a.links, b);
      yield* linkTo(b.links, a);

      const reply = yield* exchange(a.client, nodeB.environmentId, {
        term: 9,
        coordinatorId: nodeA.environmentId,
      });
      expect(reply).toEqual({ term: 9, coordinatorId: "node-a" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 9, coordinatorId: "node-a" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("不是本机也不是已配对机器的协调者被拒，库不变", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(bLedger, 8, "node-b"))._tag).toBe("current");
      const b = yield* serveTerms(nodeB, bLedger);
      const a = yield* serveApart(nodeA);
      yield* linkTo(a.links, b);
      yield* linkTo(b.links, a);

      const denied = yield* exchange(a.client, nodeB.environmentId, {
        term: 99,
        coordinatorId: EnvironmentId.make("rogue-machine"),
      }).pipe(Effect.flip);
      expect(denied.code).toBe("invalid_request");
      expect(denied.message).toContain("rogue-machine");
      expect(yield* readTerm(bLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("没互配的机器交换请求在身份验证处被拒，库不变", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(bLedger, 8, "node-b"))._tag).toBe("current");
      const b = yield* serveTerms(nodeB, bLedger);
      const stranger = yield* serveApart(descriptorOf("stranger", "Stranger"));
      yield* linkTo(stranger.links, b);

      const denied = yield* exchange(stranger.client, nodeB.environmentId, {
        term: 99,
        coordinatorId: nodeB.environmentId,
      }).pipe(Effect.flip);
      expect(denied.code).toBe("orchestration_error");
      expect(denied.message).toContain("could not verify this environment's identity");
      expect(yield* readTerm(bLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/**
 * One machine serving both fleet toolkits on its own ledger, as production does:
 * term writes and lease writes share one file.
 */
const machineLayer = (descriptor: typeof nodeA, filename: string) =>
  Layer.mergeAll(
    McpHttpServer.layerFleetClaimsToolkit.pipe(
      Layer.provide(claimsLayer(filename, descriptor.environmentId)),
    ),
    McpHttpServer.layerFleetCoordinatorToolkit.pipe(
      Layer.provide(FleetCoordinator.layerForTest(filename)),
      Layer.provide(FleetCoordinatorSessions.layerForTest),
    ),
  );

const serveMachine = (descriptor: typeof nodeA, filename: string) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, machineLayer(descriptor, filename)).pipe(Effect.provideContext(server)),
    ),
  );

const handoverCall = (
  client: PeerMcpClient.PeerMcpClient["Service"],
  environmentId: typeof nodeA.environmentId,
  input: FleetTermHandoverInput = {},
) =>
  client.call({
    environmentId,
    tool: "fleet_term_handover",
    arguments: input,
    limits,
    success: FleetTermHandoverResult,
  });

const claimAt = (
  client: PeerMcpClient.PeerMcpClient["Service"],
  environmentId: typeof nodeA.environmentId,
  input: FleetClaimClaimInput,
) =>
  client.call({
    environmentId,
    tool: "fleet_claim",
    arguments: input,
    limits,
    success: FleetClaimClaimResult,
  });

const readClaimsRows = (filename: string) =>
  Effect.gen(function* () {
    const context = yield* NodeSqliteClient.layer({ filename }).pipe(Layer.build);
    const sql = Context.get(context, SqlClient.SqlClient);
    return yield* sql<{
      readonly fleet_id: string;
      readonly repo: string;
      readonly issue: number;
      readonly task_id: string;
      readonly claimed_by: string;
      readonly holder_environment: string | null;
      readonly lease_until: string;
      readonly executor: string;
      readonly state: string | null;
      readonly fencing: string | null;
      readonly attempt: number;
      readonly claim_idempotency_key: string | null;
      readonly renew_idempotency_key: string | null;
      readonly renew_lease_until: string | null;
      readonly release_idempotency_key: string | null;
    }>`
      SELECT fleet_id, repo, issue, task_id, claimed_by, holder_environment, lease_until, executor,
        state, fencing, attempt, claim_idempotency_key, renew_idempotency_key, renew_lease_until,
        release_idempotency_key
      FROM node_claims
      ORDER BY repo, issue, task_id
    `;
  });

it.effect("协调者在线交出后旧机停写、新机接写，存量租约原样保留", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      const eLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 1, "node-a"))._tag).toBe("current");
      const a = yield* serveMachine(nodeA, aLedger);
      const b = yield* serveMachine(nodeB, bLedger);
      const executor = yield* serveMachine(nodeE, eLedger);
      yield* linkTo(executor.links, a);
      yield* linkTo(a.links, executor);
      yield* linkTo(executor.links, b);
      yield* linkTo(b.links, executor);
      yield* linkTo(b.links, a);
      yield* linkTo(a.links, b);

      const held = yield* claimAt(
        executor.client,
        nodeA.environmentId,
        claimInput("example/one", "root", "e-root"),
      );
      expect(held.outcome).toBe("claimed");
      const rowsBefore = yield* readClaimsRows(aLedger);
      expect(rowsBefore).toHaveLength(1);

      const result = yield* handoverCall(b.client, nodeA.environmentId);
      expect(result).toEqual({ outcome: "handed-over", term: 2, coordinatorId: "node-b" });
      expect(yield* readTerm(aLedger)).toEqual({ term: 2, coordinatorId: "node-b" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 2, coordinatorId: "node-b" });
      expect(yield* readTerm(eLedger)).toEqual({ term: 2, coordinatorId: "node-b" });

      const denied = yield* claimAt(
        executor.client,
        nodeA.environmentId,
        claimInput("example/one", "after", "e-after"),
      ).pipe(Effect.flip);
      expect(denied.code).toBe("orchestration_error");
      expect(denied.message).toContain("not the fleet coordinator");
      expect(yield* readClaimsRows(aLedger)).toEqual(rowsBefore);

      const fresh = yield* claimAt(
        executor.client,
        nodeB.environmentId,
        claimInput("example/one", "fresh", "e-fresh"),
      );
      expect(fresh.outcome).toBe("claimed");
      expect(yield* readClaimsRows(bLedger)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("交出后任期加一，交给 ID 更小的机器也让旧快照持有者收敛", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const oldMachine = descriptorOf("node-z", "Old Coordinator");
      const staleHolder = descriptorOf("node-m", "Stale Holder");
      const oldLedger = yield* tempLedger;
      const newLedger = yield* tempLedger;
      const staleLedger = yield* tempLedger;
      // The stale holder still believes (1, node-z); node-a is the smaller id and
      // would lose a same-term tie-break, so the handover must bump the term.
      expect((yield* writeTerm(oldLedger, 1, "node-z"))._tag).toBe("current");
      expect((yield* writeTerm(staleLedger, 1, "node-z"))._tag).toBe("current");
      const old = yield* serveMachine(oldMachine, oldLedger);
      const newer = yield* serveMachine(nodeA, newLedger);
      const holder = yield* serveMachine(staleHolder, staleLedger);
      yield* linkTo(newer.links, old);
      yield* linkTo(old.links, newer);
      yield* linkTo(old.links, holder);
      yield* linkTo(holder.links, old);
      yield* linkTo(holder.links, newer);
      yield* linkTo(newer.links, holder);

      const result = yield* handoverCall(newer.client, oldMachine.environmentId);
      expect(result).toEqual({ outcome: "handed-over", term: 2, coordinatorId: "node-a" });
      expect(yield* readTerm(oldLedger)).toEqual({ term: 2, coordinatorId: "node-a" });
      expect(yield* readTerm(newLedger)).toEqual({ term: 2, coordinatorId: "node-a" });
      expect(yield* readTerm(staleLedger)).toEqual({ term: 2, coordinatorId: "node-a" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("两机同时请求交出只有一个成功，另一个得到过期快照并收敛到胜出者", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      const cLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 1, "node-a"))._tag).toBe("current");
      const a = yield* serveMachine(nodeA, aLedger);
      const b = yield* serveMachine(nodeB, bLedger);
      const c = yield* serveMachine(nodeC, cLedger);
      for (const [from, to] of [
        [a, b],
        [b, a],
        [a, c],
        [c, a],
        [b, c],
        [c, b],
      ] as const) {
        yield* linkTo(from.links, to);
      }

      const [toB, toC] = yield* Effect.all(
        [handoverCall(b.client, nodeA.environmentId), handoverCall(c.client, nodeA.environmentId)],
        { concurrency: "unbounded" },
      );
      const winner = [toB, toC].find((result) => result.outcome !== "stale");
      const loser = [toB, toC].find((result) => result.outcome === "stale");
      expect(winner?.outcome).toBe("handed-over");
      expect(winner?.term).toBe(2);
      expect(loser).toEqual({
        outcome: "stale",
        term: 2,
        coordinatorId: winner!.coordinatorId,
      });
      for (const filename of [aLedger, bLedger, cLedger]) {
        expect(yield* readTerm(filename)).toEqual({
          term: 2,
          coordinatorId: winner!.coordinatorId,
        });
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("目标已知更大任期时交出返回过期，本机当场采纳该快照", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 1, "node-a"))._tag).toBe("current");
      expect((yield* writeTerm(bLedger, 8, "node-b"))._tag).toBe("current");
      const a = yield* serveMachine(nodeA, aLedger);
      const b = yield* serveMachine(nodeB, bLedger);
      yield* linkTo(b.links, a);
      yield* linkTo(a.links, b);

      const result = yield* handoverCall(b.client, nodeA.environmentId);
      expect(result).toEqual({ outcome: "stale", term: 8, coordinatorId: "node-b" });
      expect(yield* readTerm(aLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 8, coordinatorId: "node-b" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("推送确认丢失后重复交出幂等：再推一次成功、任期不再推进", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 1, "node-a"))._tag).toBe("current");
      const a = yield* serveMachine(nodeA, aLedger);
      const b = yield* serveMachine(nodeB, bLedger);
      yield* linkTo(b.links, a);
      yield* linkTo(a.links, b);

      const first = yield* handoverCall(b.client, nodeA.environmentId);
      expect(first).toEqual({ outcome: "handed-over", term: 2, coordinatorId: "node-b" });
      // As after a lost push confirmation: both already hold the new term. Asking
      // again must not move the term or touch the target's row.
      const second = yield* handoverCall(b.client, nodeA.environmentId);
      expect(second).toEqual({ outcome: "handed-over", term: 2, coordinatorId: "node-b" });
      expect(yield* readTerm(aLedger)).toEqual({ term: 2, coordinatorId: "node-b" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 2, coordinatorId: "node-b" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("配对机请求把协调者交给第三台机器被拒", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const aLedger = yield* tempLedger;
      const bLedger = yield* tempLedger;
      expect((yield* writeTerm(aLedger, 1, "node-a"))._tag).toBe("current");
      const a = yield* serveMachine(nodeA, aLedger);
      const b = yield* serveMachine(nodeB, bLedger);
      yield* linkTo(b.links, a);
      yield* linkTo(a.links, b);

      const denied = yield* handoverCall(b.client, nodeA.environmentId, {
        target: nodeC.environmentId,
      }).pipe(Effect.flip);
      expect(denied.code).toBe("invalid_request");
      expect(denied.message).toContain("node-c");
      expect(denied.message).toContain("only ask the coordinator for itself");
      expect(yield* readTerm(aLedger)).toEqual({ term: 1, coordinatorId: "node-a" });
      expect(yield* readTerm(bLedger)).toEqual({ term: 0, coordinatorId: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("子任务经真实 RPC 登记父号、上报状态并被接管 fencing 拒绝", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* servePeer(
        coordinator,
        McpHttpServer.layerFleetClaimsToolkit.pipe(Layer.provide(claimsLayer())),
      );
      const a = yield* serveApart(nodeA);
      const b = yield* serveApart(nodeB);
      yield* linkTo(a.links, peer);
      yield* linkTo(peer.links, a);
      yield* linkTo(b.links, peer);
      yield* linkTo(peer.links, b);

      const reportStatus = (
        client: PeerMcpClient.PeerMcpClient["Service"],
        input: FleetClaimStatusInput,
      ) =>
        client.call({
          environmentId: coordinator.environmentId,
          tool: "fleet_report_status",
          arguments: input,
          limits,
          success: FleetClaimStatusResult,
        });

      const rootClaim = yield* claim(a.client, claimInput("example/one", "root", "a-root"));
      expect(rootClaim.outcome).toBe("claimed");
      const registered = yield* claim(a.client, {
        ...claimInput("example/one", "child-1", "a-register-child"),
        parentTaskId: "root",
      });
      expect(registered.outcome).toBe("claimed");
      expect(registered.claim?.parentTaskId).toBe("root");
      expect(registered.claim?.status).toBe("working");

      const report = {
        repo: "example/one",
        issue: 7,
        taskId: "child-1",
        attempt: registered.claim!.attempt,
        fencing: registered.claim!.fencing,
        status: "failed" as const,
        pickupFailure: "diverged" as const,
      };
      const recorded = yield* reportStatus(a.client, report);
      expect(recorded.outcome).toBe("recorded");
      expect(recorded.claim?.status).toBe("failed");
      expect((yield* reportStatus(a.client, report)).outcome).toBe("recorded");

      yield* TestClock.adjust("91 seconds");
      const takeover = yield* claim(b.client, claimInput("example/one", "child-1", "b-takeover"));
      expect(takeover.outcome).toBe("claimed");
      expect(takeover.claim?.attempt).toBe(2);
      expect(takeover.claim?.parentTaskId).toBe("root");
      expect((yield* reportStatus(a.client, report)).outcome).toBe("stale");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
