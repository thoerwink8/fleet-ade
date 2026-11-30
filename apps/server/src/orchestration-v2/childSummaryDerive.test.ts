import { assert, it } from "@effect/vitest";
import {
  ACP_REGISTRY_UNDISCOVERED_MODEL,
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  GROK_BUILT_IN_MODEL,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadId,
  type ChildSummaryListItem,
  type FleetSummaryRow,
} from "@t3tools/contracts";

import { BUNDLED_MODEL_MANIFEST, resolveProviderCatalog } from "../provider/ModelManifest.ts";
import {
  deriveChildSummary,
  deriveRemoteChildSummary,
  delegateCorrectionRefusal,
  emptyPushLane,
  flushPush,
  offerPush,
  toSummaryItem,
  type SummaryFacts,
} from "./childSummaryDerive.ts";

const parent = ThreadId.make("thread:parent");
const child = ThreadId.make("thread:child");

const base = (patch: Partial<SummaryFacts> = {}): SummaryFacts => ({
  threadId: child,
  parentThreadId: parent,
  createdAtMs: 0,
  activityAtMs: 0,
  status: "running",
  approvalCommand: null,
  waitingForAnswer: false,
  items: [],
  goal: "把登录改好",
  taskText: null,
  branch: "local/112",
  pr: null,
  grandchildCount: 0,
  ...patch,
});

const snapshot = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({ instanceId, driver, models });

const row = (patch: Partial<ChildSummaryListItem> = {}): ChildSummaryListItem => ({
  threadId: child,
  parentThreadId: parent,
  revision: 1,
  phase: "在做",
  reason: "在跑",
  conclusion: null,
  needsYou: false,
  activity: "正在启动",
  goalSummary: "把登录改好",
  grandchildCount: 0,
  grandchildNote: null,
  createdAtMs: 0,
  updatedAt: "2026-11-19T00:00:00.000Z",
  ...patch,
});

it("fills Codex with the catalog display name", () => {
  const driver = ProviderDriverKind.make("codex");
  const derived = deriveChildSummary(base({ driver, modelSlug: "gpt-6-astra" }), 0);
  assert.strictEqual(derived.list.agent?.provider, PROVIDER_DISPLAY_NAMES[driver]);
  assert.strictEqual(derived.list.agent?.model, "GPT-6 Astra");
  assert.deepStrictEqual(derived.detail.agent, derived.list.agent);
});

it("fills Claude with the catalog display name", () => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const derived = deriveChildSummary(base({ driver, modelSlug: "claude-opus-5-5" }), 0);
  assert.strictEqual(derived.list.agent?.provider, PROVIDER_DISPLAY_NAMES[driver]);
  assert.strictEqual(derived.list.agent?.model, "Claude Opus 5.5");
});

it("fills Grok with the built-in display name", () => {
  const driver = ProviderDriverKind.make("grok");
  const derived = deriveChildSummary(base({ driver, modelSlug: GROK_BUILT_IN_MODEL.slug }), 0);
  assert.strictEqual(derived.list.agent?.provider, PROVIDER_DISPLAY_NAMES[driver]);
  assert.strictEqual(derived.list.agent?.model, GROK_BUILT_IN_MODEL.name);
});

it("fills Antigravity with the catalog display name", () => {
  const driver = ProviderDriverKind.make("antigravity");
  const derived = deriveChildSummary(base({ driver, modelSlug: "gemini-4-carbon" }), 0);
  assert.strictEqual(derived.list.agent?.provider, PROVIDER_DISPLAY_NAMES[driver]);
  assert.strictEqual(derived.list.agent?.model, "Gemini 4 Carbon");
});

it("fills ACP Registry with the undiscovered-model display name", () => {
  const driver = ProviderDriverKind.make("acpRegistry");
  const derived = deriveChildSummary(
    base({ driver, modelSlug: ACP_REGISTRY_UNDISCOVERED_MODEL.slug }),
    0,
  );
  assert.strictEqual(derived.list.agent?.provider, PROVIDER_DISPLAY_NAMES[driver]);
  assert.strictEqual(derived.list.agent?.model, ACP_REGISTRY_UNDISCOVERED_MODEL.name);
});

it("names a Grok model the manifest does not list from the provider snapshot", () => {
  const driver = ProviderDriverKind.make("grok");
  const derived = deriveChildSummary(
    base({
      driver,
      modelSlug: "grok-5-fast",
      providers: [snapshot("grok", "grok", [{ slug: "grok-5-fast", name: "Grok 5 Fast" }])],
    }),
    0,
  );
  assert.deepStrictEqual(derived.list.agent, { provider: "Grok", model: "Grok 5 Fast" });
  const bare = deriveChildSummary(base({ driver, modelSlug: "grok-5-fast" }), 0);
  assert.deepStrictEqual(bare.list.agent, { provider: "Grok", model: "grok-5-fast" });
});

it("falls back to the raw slug for a Codex model outside the manifest", () => {
  const derived = deriveChildSummary(
    base({ driver: "codex", modelSlug: "not-a-catalog-model" }),
    0,
  );
  assert.deepStrictEqual(derived.list.agent, { provider: "Codex", model: "not-a-catalog-model" });
  const other = deriveChildSummary(
    base({
      driver: "codex",
      modelSlug: "not-a-catalog-model",
      providers: [snapshot("codex", "codex", [{ slug: "other", name: "Other" }])],
    }),
    0,
  );
  assert.strictEqual(other.list.agent?.model, "not-a-catalog-model");
});

it("matches a custom instance snapshot ahead of the driver's other snapshots", () => {
  const derived = deriveChildSummary(
    base({
      driver: "claudeAgent",
      providerInstanceId: "claude-work",
      modelSlug: "claude-x",
      providers: [
        snapshot("claudeAgent", "claudeAgent", [{ slug: "claude-x", name: "Default X" }]),
        snapshot("claude-work", "claudeAgent", [{ slug: "claude-x", name: "Work X" }]),
      ],
    }),
    0,
  );
  assert.deepStrictEqual(derived.list.agent, { provider: "Claude", model: "Work X" });
});

it("resolves the Antigravity default slug to the catalog default model", () => {
  const derived = deriveChildSummary(
    base({ driver: "antigravity", modelSlug: ANTIGRAVITY_DEFAULT_MODEL }),
    0,
  );
  const catalog = resolveProviderCatalog(
    BUNDLED_MODEL_MANIFEST,
    ProviderDriverKind.make("antigravity"),
  );
  const defaultName = catalog?.models.find(
    (model) => model.slug === catalog.defaultChatModel,
  )?.name;
  assert.ok(defaultName !== undefined && defaultName !== ANTIGRAVITY_DEFAULT_MODEL);
  assert.deepStrictEqual(derived.list.agent, { provider: "Antigravity", model: defaultName });
});

it("keeps the placeholder default name on a remote row instead of this machine's default", () => {
  const remoteFacts = (driver: string, modelSlug: string) =>
    deriveRemoteChildSummary({
      threadId: ThreadId.make("thread:remote-placeholder"),
      parentThreadId: parent,
      environmentId: EnvironmentId.make("env-remote-placeholder"),
      environmentLabel: "Linux Box",
      createdAtMs: 0,
      subagentStatus: "running",
      title: null,
      prompt: "run it",
      result: null,
      fleetRow: null,
      linkState: null,
      previousActivity: null,
      previousBranch: null,
      previousCommit: null,
      previousTitle: null,
      previousRepo: null,
      providerInstanceId: driver,
      modelSlug,
      providers: [
        snapshot("acpRegistry", "acpRegistry", [
          { slug: "local-pick", name: "Local Pick", isDefault: true },
        ] as never),
        snapshot("antigravity", "antigravity", [
          { slug: "local-ag", name: "Local AG", isDefault: true },
        ] as never),
      ],
    });
  assert.strictEqual(
    remoteFacts("acpRegistry", ACP_REGISTRY_UNDISCOVERED_MODEL.slug).list.agent?.model,
    ACP_REGISTRY_UNDISCOVERED_MODEL.name,
  );
  const catalog = resolveProviderCatalog(
    BUNDLED_MODEL_MANIFEST,
    ProviderDriverKind.make("antigravity"),
  );
  const defaultName = catalog?.models.find(
    (model) => model.slug === catalog.defaultChatModel,
  )?.name;
  assert.ok(defaultName !== undefined);
  assert.strictEqual(
    remoteFacts("antigravity", ANTIGRAVITY_DEFAULT_MODEL).list.agent?.model,
    defaultName,
  );
});

it("leaves the agent off when the provider is not one we display", () => {
  const remote = deriveChildSummary(base({ driver: "remote", modelSlug: "gpt-6-astra" }), 0);
  assert.strictEqual(remote.list.agent, undefined);
});

it("names a file edit and a command without keeping the diff or output", () => {
  const derived = deriveChildSummary(
    base({
      items: [
        {
          type: "file_change",
          status: "completed",
          fileName: "apps/web/src/Login.tsx",
          additions: 3,
          deletions: 1,
        },
        { type: "command_execution", status: "completed", command: "vp test run a\nfull output" },
      ],
    }),
    0,
  );
  assert.strictEqual(derived.list.activity, "在改 Login.tsx");
  assert.strictEqual(derived.list.phase, "在做");
  assert.strictEqual(derived.detail.latestCommand, "vp test run a");
  assert.deepStrictEqual(derived.detail.files, [
    { path: "apps/web/src/Login.tsx", additions: 3, deletions: 1 },
  ]);
  assert.strictEqual(derived.detail.avoid, "没有写别碰");
  assert.strictEqual("diffStr" in derived.detail, false);
});

it("truncates a command and an assistant line to 80 characters", () => {
  const long = "a".repeat(120);
  const command = deriveChildSummary(
    base({ items: [{ type: "command_execution", status: "running", command: long }] }),
    0,
  );
  assert.strictEqual(command.list.activity, `在跑 ${"a".repeat(80)}`);
  assert.strictEqual(command.idleEligible, false);
  const assistant = deriveChildSummary(
    base({ items: [{ type: "assistant_message", status: "completed", text: `${long}\nsecond` }] }),
    0,
  );
  assert.strictEqual(assistant.list.activity, "a".repeat(80));
});

it("keeps a running command and a pending answer out of silence", () => {
  const running = deriveChildSummary(
    base({ items: [{ type: "command_execution", status: "running", command: "vp test" }] }),
    10 * 60 * 1000,
  );
  assert.strictEqual(running.list.phase, "在做");
  assert.strictEqual(running.list.reason, "在跑");
  const waiting = deriveChildSummary(base({ waitingForAnswer: true }), 10 * 60 * 1000);
  assert.strictEqual(waiting.list.phase, "在做");
  assert.strictEqual(waiting.list.activity, "在等你回答");
  assert.strictEqual(waiting.list.needsYou, false);
});

it("marks three quiet minutes as stuck without rewriting the sentence", () => {
  const quiet = deriveChildSummary(
    base({ items: [{ type: "file_change", status: "completed", fileName: "a.ts" }] }),
    3 * 60 * 1000,
  );
  assert.strictEqual(quiet.list.phase, "卡住");
  assert.strictEqual(quiet.list.reason, "没动静");
  assert.strictEqual(quiet.list.activity, "在改 a.ts");
  assert.strictEqual(quiet.list.needsYou, false);
  const before = deriveChildSummary(
    base({ items: [{ type: "file_change", status: "completed", fileName: "a.ts" }] }),
    3 * 60 * 1000 - 1,
  );
  assert.strictEqual(before.list.phase, "在做");
});

it("marks a live delegation timed out without ending it", () => {
  const timedOut = deriveChildSummary(base({ status: "running", timedOut: true }), 0).list;
  assert.strictEqual(timedOut.phase, "卡住");
  assert.strictEqual(timedOut.reason, "超时");
  assert.strictEqual(timedOut.activity, "超时");
  assert.strictEqual(timedOut.conclusion, null);
  const finished = deriveChildSummary(base({ status: "completed", timedOut: true }), 0).list;
  assert.strictEqual(finished.reason, "没有 PR");
});

it("treats command approval as the only needs-you stuck reason", () => {
  const approval = deriveChildSummary(
    base({ status: "waiting", approvalCommand: "rm -rf data\nextra" }),
    0,
  );
  assert.strictEqual(approval.list.phase, "卡住");
  assert.strictEqual(approval.list.needsYou, true);
  assert.strictEqual(approval.list.reason, "等你批准：rm -rf data");
  assert.strictEqual(approval.list.conclusion, null);
});

it("maps queue, failure, cancel, and pull-request conclusions", () => {
  assert.strictEqual(deriveChildSummary(base({ status: "queued" }), 0).list.reason, "排队中");
  const failed = deriveChildSummary(base({ status: "failed" }), 0).list;
  assert.strictEqual(failed.phase, "卡住");
  assert.strictEqual(failed.reason, "失败");
  assert.strictEqual(failed.needsYou, false);
  assert.strictEqual(
    deriveChildSummary(base({ status: "cancelled" }), 0).list.conclusion,
    "已取消",
  );
  const completed = deriveChildSummary(base({ status: "completed" }), 0).list;
  assert.strictEqual(completed.phase, "做完");
  assert.strictEqual(completed.reason, "没有 PR");
  assert.strictEqual(completed.conclusion, "没有 PR");
  assert.strictEqual(completed.activity, "没有 PR");
  assert.strictEqual(completed.needsYou, false);
  assert.strictEqual(
    deriveChildSummary(base({ status: "completed", pr: { number: 4, state: "open" } }), 0).list
      .conclusion,
    "等验收",
  );
  assert.strictEqual(
    deriveChildSummary(base({ status: "completed", pr: { number: 4, state: "merged" } }), 0).list
      .reason,
    "已合并",
  );
  assert.strictEqual(
    deriveChildSummary(base({ status: "completed", pr: { number: 4, state: "closed" } }), 0).list
      .reason,
    "PR 已关闭",
  );
  assert.strictEqual(
    deriveChildSummary(base({ status: "completed", pr: { number: 4, state: "unknown" } }), 0).list
      .conclusion,
    "合并状态未知",
  );
});

it("counts grandchildren on the row and does not invent an outlook", () => {
  const derived = deriveChildSummary(base({ grandchildCount: 2 }), 0);
  assert.strictEqual(derived.list.grandchildNote, "它还派了 2 个");
  assert.strictEqual(derived.detail.outlook, null);
});

it("drops command output and diffs when reading a turn item", () => {
  const item = toSummaryItem({
    type: "command_execution",
    status: "completed",
    input: "vp test",
    output: "secret log",
    diffStr: "should not survive",
  });
  assert.deepStrictEqual(item, {
    type: "command_execution",
    status: "completed",
    command: "vp test",
  });
  assert.strictEqual("output" in item, false);
});

it("sends the terminal row immediately and does not drop it inside the throttle window", () => {
  const first = offerPush(emptyPushLane, row({ activity: "在改 a.ts", revision: 1 }), 0);
  assert.strictEqual(first.emit?.activity, "在改 a.ts");
  const second = offerPush(first.lane, row({ activity: "在改 b.ts", revision: 2 }), 100);
  assert.strictEqual(second.emit, null);
  assert.strictEqual(second.armMs, 2000);
  const done = offerPush(
    second.lane,
    row({
      phase: "做完",
      reason: "没有 PR",
      conclusion: "没有 PR",
      activity: "没有 PR",
      revision: 3,
    }),
    500,
  );
  assert.strictEqual(done.emit?.phase, "做完");
  assert.strictEqual(done.lane.pending, null);
  const late = flushPush(done.lane, 3000);
  assert.strictEqual(late.emit, null);
});

it("coalesces non-terminal updates into the flush and skips an unchanged row", () => {
  const first = offerPush(emptyPushLane, row({ revision: 1 }), 0);
  const second = offerPush(first.lane, row({ activity: "在改 a.ts", revision: 2 }), 100);
  const third = offerPush(second.lane, row({ activity: "在改 b.ts", revision: 3 }), 200);
  assert.strictEqual(third.armMs, null);
  const flushed = flushPush(third.lane, 2100);
  assert.strictEqual(flushed.emit?.activity, "在改 b.ts");
  const again = offerPush(flushed.lane, flushed.emit!, 2200);
  assert.strictEqual(again.emit, null);
});

it("pushes a needs-you change without waiting", () => {
  const first = offerPush(emptyPushLane, row(), 0);
  const approval = offerPush(
    first.lane,
    row({ phase: "卡住", reason: "等你批准：rm", needsYou: true, revision: 2 }),
    50,
  );
  assert.strictEqual(approval.emit?.needsYou, true);
});

it("refuses a send once a delegated child was stopped", () => {
  const delegated = {
    lineage: { relationshipToParent: "subagent" as const },
    creationSource: "server",
    status: "cancelled",
  };
  assert.strictEqual(delegateCorrectionRefusal(delegated), "这条已经停了");
  assert.strictEqual(
    delegateCorrectionRefusal({ ...delegated, status: "interrupted" }),
    "这条已经停了",
  );
  assert.strictEqual(delegateCorrectionRefusal({ ...delegated, status: "completed" }), undefined);
  assert.strictEqual(delegateCorrectionRefusal({ ...delegated, status: "running" }), undefined);
  assert.strictEqual(
    delegateCorrectionRefusal({
      lineage: { relationshipToParent: null },
      creationSource: "web",
      status: "cancelled",
    }),
    undefined,
  );
});

it("derives remote child rows from FleetSummary and marks unreachable rows stuck while keeping last progress", () => {
  const remoteEnv = EnvironmentId.make("env-box");
  const remoteThread = ThreadId.make("thread:remote-child");
  const fleetRow: FleetSummaryRow = {
    environmentId: remoteEnv,
    repo: "thoerwink8/fleet-ade",
    threadId: remoteThread,
    title: "Cross-machine build",
    phase: "working",
    reason: "running",
    needsYou: false,
    lastProgress: "Running server tests",
    branch: "local/118-fleet-row",
    commit: "deadbeef1234",
    updatedAt: "2026-11-24T00:00:00.000Z",
    stale: false,
    revision: 1,
  };
  const live = deriveRemoteChildSummary({
    threadId: remoteThread,
    parentThreadId: parent,
    environmentId: remoteEnv,
    environmentLabel: "Linux Box",
    createdAtMs: 1000,
    subagentStatus: "running",
    title: "Cross-machine build",
    prompt: "Run server tests on Linux Box",
    result: null,
    fleetRow,
    linkState: { kind: "reachable", label: "Linux Box" },
    previousActivity: null,
    previousBranch: null,
    previousCommit: null,
    previousTitle: null,
    previousRepo: null,
    driver: "remote",
    providerInstanceId: "codex",
    modelSlug: "gpt-6-astra",
  });
  assert.strictEqual(live.list.phase, "在做");
  assert.deepStrictEqual(live.list.agent, { provider: "Codex", model: "GPT-6 Astra" });
  assert.strictEqual(live.list.environmentId, remoteEnv);
  assert.strictEqual(live.list.environmentLabel, "Linux Box");
  assert.strictEqual(live.list.title, "Cross-machine build");
  assert.strictEqual(live.list.activity, "Running server tests");
  assert.strictEqual(live.list.branch, "local/118-fleet-row");
  assert.strictEqual(live.list.commit, "deadbeef1234");
  assert.strictEqual(live.list.stale, undefined);
  assert.strictEqual(live.idleEligible, false);

  const offline = deriveRemoteChildSummary({
    threadId: remoteThread,
    parentThreadId: parent,
    environmentId: remoteEnv,
    environmentLabel: "Linux Box",
    createdAtMs: 1000,
    subagentStatus: "running",
    title: "Cross-machine build",
    prompt: "Run server tests on Linux Box",
    result: null,
    fleetRow: { ...fleetRow, stale: true, staleReason: "environment offline" },
    linkState: { kind: "reachable", label: "Linux Box" },
    previousActivity: live.list.activity,
    previousBranch: live.detail.branch,
    previousCommit: live.detail.commit,
    previousTitle: live.list.title ?? null,
    previousRepo: live.list.repo ?? null,
  });
  assert.strictEqual(offline.list.phase, "卡住");
  assert.strictEqual(offline.list.reason, "执行环境连不上");
  assert.strictEqual(offline.list.stale, true);
  assert.strictEqual(offline.list.staleReason, "environment offline");
  assert.strictEqual(offline.list.needsYou, true);
  assert.strictEqual(offline.list.activity, "Running server tests");
  assert.strictEqual(offline.detail.branch, "local/118-fleet-row");
  assert.strictEqual(offline.detail.commit, "deadbeef1234");
});

it("names a local child's row by its thread title, live or finished, and leaves a blank title off", () => {
  const live = deriveChildSummary(base({ title: "整理发票脚本" }), 0);
  assert.strictEqual(live.list.title, "整理发票脚本");
  assert.strictEqual(live.detail.title, "整理发票脚本");
  for (const status of ["completed", "failed", "cancelled"]) {
    assert.strictEqual(
      deriveChildSummary(base({ title: "整理发票脚本", status }), 0).list.title,
      "整理发票脚本",
    );
  }
  assert.strictEqual(deriveChildSummary(base({ title: "  " }), 0).list.title, undefined);
  assert.strictEqual(deriveChildSummary(base({ title: null }), 0).list.title, undefined);
});
