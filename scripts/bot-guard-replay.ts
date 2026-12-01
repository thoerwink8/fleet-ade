// @effect-diagnostics nodeBuiltinImport:off
// Replays the shell commands and MCP tool calls stored in a T3 database COPY through the bot action policy.
// Read only: it opens the file read-only and refuses to run on the live ~/.t3 database.
// Excluded from scripts/tsconfig.json: it imports the production classifier by path and is run with node.
// Run: node scripts/bot-guard-replay.ts --db <path-to-copy>
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  classifyBotAction,
  type BotAction,
} from "../packages/provider-core/src/server/botActionPolicy.ts";

const DETAIL_LIMIT = 200;
/** Claude and similar providers store shell calls as dynamic tools with these names. */
const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "shell"]);
/** MCP server name of our own tools; its calls go through the t3-tool rule. */
const OWN_MCP_SERVER = "t3-code";

function parseArgs(argv: ReadonlyArray<string>): string {
  const index = argv.indexOf("--db");
  const dbPath = index === -1 ? undefined : argv[index + 1];
  if (dbPath === undefined || dbPath.startsWith("-")) {
    console.error("Usage: node scripts/bot-guard-replay.ts --db <path-to-copy>");
    process.exit(2);
  }
  return NodePath.resolve(dbPath);
}

function refuseLiveDatabase(dbPath: string): void {
  // realpath so a symlink or junction into ~/.t3 cannot slip past the check.
  const liveDir = NodePath.resolve(NodeOS.homedir(), ".t3");
  const live = NodeFS.existsSync(liveDir) ? NodeFS.realpathSync(liveDir) : liveDir;
  if (!NodeFS.existsSync(dbPath)) {
    console.error(`No such file: ${dbPath}`);
    process.exit(2);
  }
  const relative = NodePath.relative(live, NodeFS.realpathSync(dbPath));
  if (!relative.startsWith("..") && !NodePath.isAbsolute(relative)) {
    console.error(
      `Refusing to open ${dbPath}: replay only reads a copy, never the live ~/.t3 data.`,
    );
    process.exit(2);
  }
}

/** Masks paths and secret-looking tokens so printed details can be shared. */
function redact(text: string): string {
  return text
    .replace(
      /(--?(?:token|password|passwd|secret|api-?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/giu,
      "$1<redacted>",
    )
    .replace(/\bBearer\s+\S+/giu, "Bearer <redacted>")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/giu, "$1<redacted>@")
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/gu, "<redacted>")
    .replace(/\b(?:ghp|gho|ghs|github_pat|xox[a-z])[_-][A-Za-z0-9_-]{8,}/gu, "<redacted>")
    .replace(/[A-Za-z]:[\\/][^\s"']*/gu, "<redacted>")
    .replace(/(?<![\w.:])~?\/[^\s"']*/gu, "<redacted>")
    .replace(/[A-Za-z0-9_+=-]{32,}/gu, "<redacted>");
}

function truncate(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > DETAIL_LIMIT ? `${flat.slice(0, DETAIL_LIMIT)}...` : flat;
}

interface Extracted {
  readonly action: BotAction;
  readonly label: string;
}

function extract(type: string, payloadJson: string): Extracted | null {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (type === "command_execution") {
    return typeof payload.input === "string"
      ? { action: { kind: "shell", command: payload.input }, label: payload.input }
      : null;
  }
  const toolName = typeof payload.toolName === "string" ? payload.toolName : null;
  if (toolName === null) return null;
  if (SHELL_TOOL_NAMES.has(toolName.toLowerCase())) {
    const input = payload.input;
    const command =
      typeof input === "object" && input !== null
        ? (input as Record<string, unknown>).command
        : undefined;
    return typeof command === "string"
      ? { action: { kind: "shell", command }, label: command }
      : null;
  }
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  if (mcp === null) return null;
  const [, server, tool] = mcp;
  if (server === OWN_MCP_SERVER) {
    return { action: { kind: "t3-tool", name: tool! }, label: toolName };
  }
  return { action: { kind: "mcp", server: server!, tool: tool! }, label: toolName };
}

function main(): void {
  const dbPath = parseArgs(process.argv.slice(2));
  refuseLiveDatabase(dbPath);
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  const rows = db
    .prepare(
      `SELECT type, payload_json AS payloadJson
       FROM orchestration_v2_projection_turn_items
       WHERE type IN ('command_execution', 'dynamic_tool')
       ORDER BY updated_at, turn_item_id`,
    )
    .all() as ReadonlyArray<{ type: string; payloadJson: string }>;
  db.close();

  const total = { shell: 0, mcp: 0, t3Tool: 0 };
  const hits = new Map<string, number>();
  const details: string[] = [];
  for (const row of rows) {
    const extracted = extract(row.type, row.payloadJson);
    if (extracted === null) continue;
    if (extracted.action.kind === "shell") total.shell += 1;
    else if (extracted.action.kind === "mcp") total.mcp += 1;
    else total.t3Tool += 1;
    const result = classifyBotAction(extracted.action);
    if (result.decision !== "hold") continue;
    hits.set(result.ruleId, (hits.get(result.ruleId) ?? 0) + 1);
    details.push(
      `${result.ruleId} [${result.category}] ${extracted.action.kind}: ${truncate(redact(extracted.label))}`,
    );
  }

  const count = total.shell + total.mcp + total.t3Tool;
  console.log(
    `total: ${count} (shell ${total.shell}, third-party mcp ${total.mcp}, t3 tools ${total.t3Tool})`,
  );
  console.log(`held: ${details.length}`);
  console.log("hits by rule:");
  for (const [ruleId, hit] of [...hits].toSorted((a, b) => b[1] - a[1])) {
    console.log(`  ${ruleId}: ${hit}`);
  }
  console.log("details:");
  for (const line of details) console.log(`  ${line}`);
}

main();
