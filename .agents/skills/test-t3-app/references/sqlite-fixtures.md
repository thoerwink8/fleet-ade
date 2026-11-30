# SQLite fixtures

Load this reference only when inspecting or seeding local T3 state directly.

## Select the correct database

When `--base-dir` or `--home-dir` is explicit, runtime state lives under `<base-dir>/userdata` and the database path is `<base-dir>/userdata/statev2.sqlite`. The `<base-dir>/dev` state directory is only the fallback for an implicit development home, preventing an ordinary `vp run dev` from touching production state.

The server copies the V1 `state.sqlite` into `statev2.sqlite` only when `statev2.sqlite` is missing. After the first start, edits to `state.sqlite` change nothing.

Start the target runtime once before seeding so all migrations have run. Use an isolated base directory. Stop the server before writes to avoid racing application state or an active projection.

## Use the helper

List tables:

```bash
node apps/server/scripts/t3-sqlite-state.ts query \
  --base-dir <base-dir> \
  --sql "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name"
```

Inspect current columns before writing a fixture:

```bash
node apps/server/scripts/t3-sqlite-state.ts query \
  --base-dir <base-dir> \
  --sql "PRAGMA table_info(orchestration_v2_projection_threads)"
```

Apply a SQL fixture from a file:

```bash
node apps/server/scripts/t3-sqlite-state.ts exec \
  --base-dir <base-dir> \
  --file /tmp/t3-seed.sql
```

Use one statement per invocation for both `query` and `exec`; the helper wraps writes in a transaction and prints the backup path after a successful mutation. Use a single insert with multiple value rows when a fixture needs several records.

## Seed projection data carefully

Clients read projects from `projection_projects` and everything else from the `orchestration_v2_projection_*` tables: threads, runs, messages, turn items, runtime requests, plans, and provider sessions. The older `projection_thread*` tables hold V1 history, which the server imports once per thread at startup; later edits there do not reach the UI.

Most V2 rows carry a `payload_json` that must decode against the schemas in `packages/contracts/src/orchestrationV2.ts`. The safest start is a row the app wrote itself: create a thread through the UI, copy its rows, and edit them. Keep identifiers unique, timestamps as ISO strings, and related project, thread, and run IDs consistent.

Direct projection writes are appropriate for ephemeral visual states, edge-case counts, long titles, long timelines, and similar UI fixtures. They do not create a coherent event history. Leave the event log (`orchestration_events`) unchanged, and do not use direct projection writes to claim backend business behavior works.

Use the app's commands or APIs for behavior tests. Use `node apps/server/src/bin.ts auth ...` for auth state rather than editing `auth_pairing_links` or `auth_sessions`.

## Parent and child sessions with assist state

A child session's summary (`child_session_summary`) is derived by the server, so neither it nor its parent link can be inserted directly. Two writes look right and fail:

- Inserting into `child_session_summary` is wiped: the `layerWorker` deletes rows it did not derive on start.
- Writing a thread row into `orchestration_v2_projection_threads` fails to decode (`createdBy` is missing).

Create both threads through the command path, then edit only the parent link and the assist state:

1. With the dev server running, mint a token (`node apps/server/src/bin.ts auth session issue --base-dir .t3 --token-only`), create a project with `POST /api/projects/mutate`, and dispatch two `thread.create` commands through the `orchestration.dispatchCommand` WS RPC. Copy the project, ticket and `RpcClient` setup from `apps/server/scripts/verify-background-live.ts`. Each command needs `createdBy: "user"`, `creationSource: "web"`, `runtimeMode`, `interactionMode`, `branch: null`, `worktreePath: null` and a `modelSelection` of the `devReplay` instance. No model runs.
2. Stop the server. Point the child at the parent, one statement per `exec`:

   ```sql
   UPDATE orchestration_v2_projection_threads
   SET payload_json = json_set(payload_json,
     '$.lineage.parentThreadId', '<parent>',
     '$.lineage.rootThreadId', '<parent>',
     '$.lineage.relationshipToParent', 'subagent')
   WHERE thread_id = '<child>'
   ```

3. Start and stop the server once more. The server derives the `child_session_summary` row on start. Read its `goal`, `avoid`, `activity`, `files_json` and `latest_command`.
4. Seed `command_assist_state` with `activity`, `outlook`, `drift` and `handback` in `state_json`. Set `cacheKey` to the sha256 hex of `goal\navoid\nactivity\n<files as path:additions:deletions, comma-joined>\nlatest_command\nadditions\ndeletions`, with `avoid` as `""` when the row says `没有写别碰`. A matching key makes opening the detail show your text instead of calling a model; a stale one calls it, and a real instance bills.
5. In `settings.json` set the rows under `commandAssist` (`activity`, `drift`, `handback`), each `{ "enabled": true, "modelSelection": { "instanceId": "<unknown>", "model": "none" } }`. An unknown instance makes any call fail for free, which is how the failed and retry states are reached. The server reloads the file while running.
6. Start the server. Open the parent, then 会话详情, then the child row.
