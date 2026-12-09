# Performance regression checks

The v2 transport has a focused regression command:

```bash
vp run test:perf:v2-wire
```

It exercises the real v2 projection and client reducers. This matters because the older
built-app benchmark fixtures seed v1 orchestration events; running those fixtures against a v2
client can produce reassuring timings while missing the active transport path.

The v2 checks pin these invariants:

- Cold opens and history pages stop at about 1 MiB of encoded rows. A window that holds a user
  turn also stops at 10 user turns (20 on older pages) or 500 rows, so ordinary turns stay whole.
  Any other window, including the inside of one turn longer than 500 rows, stops at 75 rows. The
  snapshot query applies the same rule before it decodes payloads. Clients can opt into deferring
  large work groups until expansion. Messages and items outside those groups remain in normal
  history paging. Required control records and
  the at-least-one-row rule can exceed the byte target; it is not a hard cap.
- The bounded snapshot does not retain the full duplicate conversation-message table. Messages of
  a run that is still in progress are the exception: all of them accompany the window.
- Older activity is fetched in bounded HTTP pages and merged without disturbing the live scroll
  window.
- Clients with confirmed history paging opt into socket snapshot fallbacks that use the same
  bounded recent-history window and carry the cursor needed to fetch older history. Older clients
  and WebSocket-only starts retain the compatible full-snapshot fallback.
- Snapshot queries bound timeline reads per fork ancestor, not total rows: dependency and
  control records still accompany the window. Smaller socket frames alone do not establish a
  whole-server memory reduction.
- Resume catch-up checks the original 1 MiB persisted-payload budget before decoding, then
  replays at most 128 thread events and 1 MiB of projected event JSON before falling back to a
  snapshot. Raw JSON bytes are not a heap-memory cap. Raising this budget merely because output
  projects small can increase server allocations on repeated large tool updates.
- Raw command output, dynamic-tool result bodies, and inline file-change bodies are omitted at
  the wire boundary, including small outputs. Explicit failure flags and bounded result IDs
  preserve status and grouped action counts without shipping those bodies. Reasoning text,
  command lines, and search results ship when their work group loads. Subagent prompts and results
  and checkpoint control records still accompany the initial window.
  Persisted events remain complete; the existing diff endpoints still provide file content when
  requested.
  Explicit cross-environment transcript exports preserve full tool bodies so the destination
  agent can read the context. The export rejects timeline JSON above the file attachment limit
  before sending it, and before decoding any row when the tool output text alone is over that
  limit; the client still applies its attachment limit to the complete file.
- Live command output reaches a client only through `orchestration.subscribeCommandOutput`, which
  an expanded command row opens and closes with itself. Raw output deltas are never orchestration
  events: adapters send them to the
  [command output hub](../../apps/server/src/orchestration-v2/CommandOutputHub.ts) ahead of
  ingestion, which keeps one bounded tail per running command and throttles each subscriber. Do not
  route output deltas through `turn_item.updated`: a busy command would flood the event store and
  block ingestion for every other thread.
- The initial shell contains active navigation rows only. Archived rows use the dedicated archive
  query, and transcript message bodies stay in thread detail regardless of message size.
- Shell resume sends deltas plus compact repository-enrichment metadata, not another full project
  and thread snapshot. A cursor at the head sequence always resumes, even below the pruned
  boundary, so a client that just loaded the HTTP snapshot never downloads it again over the
  socket. That client also names the snapshot's project identities, and a server whose
  identities did not change since resends only the roots that resolved to no identity.
- Auto, steer, and restart sends resolve delivery from authoritative state inside the
  server's per-thread dispatch lock. Model selection and identified-checkpoint rollback also
  dispatch without first fetching a full thread projection when the server advertises support.
  Older servers retain projection-based validation. Explicit start sends already skipped that
  read, so this saving does not apply to every client send path.

When changing projection schemas, paging, shell synchronization, or thread state, run this command
alongside the focused package typechecks and a real-client pass on every affected surface. The
transport performance fixtures validate contract encoding and compare pre-compression RPC JSON
for the same synthetic workload, preserving historical application-object counts separately.
These are neither compressed WebSocket captures nor measurements of server RSS, and command
fixtures exclude unrelated settings calls and subscription events. Payload budgets belong in
these tests so regressions fail locally. The transfer budget integration test
(`apps/server/integration/transferBudgetV2.integration.test.ts`) sends the opt-ins current clients
send. Its opt-in objects are typed `Required` against the contracts, so an opt-in added to a
contract fails typecheck until the test sends it; give a fixture the data the opt-in saves. The
test caps decoded bytes and rows for a 900-row agent turn in both states: while the turn runs (the
bounded snapshot and one older page) and after it finishes (the deferred cold open over HTTP and
over the socket alone, and the first page of its deferred work). It caps the socket bytes of three
resumes that must not send a snapshot: a thread after one ordinary turn, an idle thread, and a
shell cursor too old to replay. It caps the cold-connect shell for a sidebar of settled threads and
idle subagents, and the subscription a client opens from that snapshot with its project identities.
It caps both answers of the HTTP shell route to a client that holds rows and names their cursor: the
few bytes that keep them, and the snapshot that replaces rows too old to replay. It also caps the
bytes and
the node, subagent, plan, provider turn and checkpoint counts of the bounded snapshot for a thread
of 40 finished runs behind one working run, so finished runs cannot ride along with a window. The
working run has a ready context handoff, so its history cannot ride along either.

CI prints every row in the job summary. The pull request comment compares the budgeted rows with
`main`, lists the rows that changed or failed, and names each ceiling a pull request raises. A row
added to `scenarioRows` in `TransferBudgetReport.integration.ts` reaches the pass/fail check, the
summary and the comment.

The server config has its own budget in `apps/server/src/ws.test.ts`. A client that asks for
catalog digests and status deltas gets the provider list of its first config in under 1 KiB, for a
provider with 250 slash commands and 200 skills. The lists load with the first cwd snapshot, and a
machine refresh sends back an empty provider list.

## Event store and startup

Sequence cursors must seek an index rather than scan retained history. The application sequence
index contains project events and v2 thread events; the per-thread sequence index contains only v2
thread events. Legacy-only and unknown threads must return zero without scanning other threads.
Catch-up queries keep sequence ranges and optional thread or command predicates indexable.

Startup selects recovery candidates from current projection state before reading full thread
projections. Candidate selection includes queued runs, pending runtime requests, live provider
sessions, background work, and unfinished delegated deliveries. Archived threads still participate
where recovery requires them. Completed thread history is not loaded merely to discover that no
work remains.

Projection verification decodes canonical rows in bounded pages, including shared provider records
and fork ancestry. Rebuild replays event pages through a fixed sequence within its transaction;
it must not collect the entire event log before projecting it.

Building the server's layers is sequential in long `provideMerge` chains, so a child process launched
while a layer is built delays every layer after it and the HTTP listener. A layer does not launch
`gh` or the local `codex` CLI to learn something a first caller can wait for: `GitHubHttpClient` looks
up gh's socket on the first request, and `CodexInstallation` looks at the local CLI behind the
service (`settled`), with `resolve` sharing that one probe. Measure start-up with the trace in
`server.trace.ndjson` (`T3CODE_TRACE_MIN_LEVEL=Info`): the spans between `makeWithDatabase` and
`server.startup` are the layer build.

The focused regression coverage lives in `OrchestrationEventStore.sequence.test.ts`,
`ProjectionRecovery.test.ts`, and the provider runtime recovery tests under `apps/server/src`.

On Windows, a `t3` started without the desktop handoff reads the registry PATH through PowerShell
(about 480 ms). `fixPath` does not wait for it: it merges the known CLI folders into the launch
PATH at once and reads the registry in the background. A child started before the read ends sees
the launch PATH plus those folders, so it can miss only a folder the registry gained after the
launching shell began, or a node that only the user's profile provides. Drivers copy the process
environment when built, which is before the read ends, so `ProviderHostPathRebuild` waits for it
and, if PATH grew, rebuilds every enabled instance with no live session (missing CLI, not yet
checked, Claude, custom environment). An instance with a live session keeps its old PATH, for its
tools, MCP servers and scheduled tasks, until it is next rebuilt (a restart, or a settings change
to it). Measured on the production bundle in web mode (seeded `.t3`, 7 alternating runs), HTTP
answers at a median of 1108 ms before and 733 ms after. Coverage: `os-jank.test.ts`,
`ProviderHostPathRebuild.test.ts`.

## Web startup main-thread time

A cold open on loopback is bound by main-thread execution, not bytes. In a production build the
main thread is busy for about 850 ms (median of five CPU profiles, spread about 70 ms) before the
composer shows, and Effect code is on the stack for about 200 ms of that. Most of the Effect share
is runtime work that startup needs: fibers, atom registries, and the first decode of the shell
snapshot and server config. Building schemas at module top level costs about 50 ms in
`packages/contracts`, 13 ms in `packages/client-runtime`, and 8 ms in `packages/shared`.
`Schema.decodeUnknownEffect(schema)` and `Schema.is(schema)` already compile on first use, so
wrapping them in lazy getters saves nothing. Deferring contract schema construction would
reshape `rpc.ts` and the id-table wrapper for a gain below the run-to-run spread, so do not
start there.

To attribute time per module, profile a build with `build.rolldownOptions.output.preserveModules`
and `T3CODE_REACT_PROFILING=1` (unminified). The default build merges module top levels into
one anonymous chunk function, so a CPU profile cannot tell which schema was being built. The
chunk-cycle guard in `apps/web/vite.config.ts` must be skipped for that build.

## Background work and navigation

The settlement worker reads active, unpinned threads without explicit settlement overrides from
`ProjectionStore.getSettlementCandidates`. It reads the latest run and user-message timestamps,
rejects active runs and pending requests, and checks background work using the same derivation as
the shell. It does not load archived histories, fork ancestry, transcript counts, or provider
sessions. The orchestrator still validates the current thread before applying settlement.

Read receipts use `ProjectionStore.getThread` to load only canonical thread metadata. A visit
advances `lastVisitedAt` monotonically without changing `updatedAt` or decoding history. Shell
queries read item counts from a per-thread, per-run table that turn-item triggers keep exact, and
use a partial index for nonterminal background items, including idle items. Latest user-message
reads use an index ordered by update time.

Command palette results keep live VCS and linked pull-request queries leased to the visible
viewport, including a small overscan region. Cached badges remain available while leases are
released. Local Git status reads skip divergence calculations; callers that need ahead/behind
counts keep the full status path. Cached fetch failures share the existing backoff and log only
the actual failed attempt. Unchanged desktop environment bootstrap reads retain their array
identity so polling does not invalidate subscribers.

Local trace records and provider event logs use asynchronous, serialized file writes and rotation.
Batching synchronous appends still stalls the server event loop on slow storage, especially on
Windows. While a trace write is slow, producers keep up to one trace file of records, so the spans
that time a stall survive it; records drop only while the disk stays stuck. Provider logging
retains backpressure. Shutdown drains accepted writes before closing their scope.

A performance change measures the baseline first, on the same data and for the longest task, then
reports the median of alternating runs on `main` and the branch. It also ships one behavior test
(a cache that is invalidated still behaves as before), since a speed number does not show that.

Focused coverage: `ProjectionSettlement.test.ts`, `ThreadSettlementService.test.ts`,
`runtimeLayer.test.ts`, `GitVcsDriverCore.test.ts`, and
`desktopLocal.test.ts`.
