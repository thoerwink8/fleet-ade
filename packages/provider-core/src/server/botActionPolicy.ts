/**
 * Classifies one bot action as `allow`, or `hold` when it deletes or spends. Pure.
 * It only reads the action text: scripts written first, base64 or variable-built
 * commands and browser payments are invisible, so it guards faded rules, not evasion.
 */
import { splitFirstShellCommand, tokenizeShellCommand } from "./shellTokens.ts";

export type BotAction =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "mcp"; readonly server: string; readonly tool: string }
  | {
      readonly kind: "t3-tool";
      readonly name: string;
      /**
       * Whether the call leaves this environment, for the tools held only when it does. The
       * policy cannot tell by itself, so a caller that leaves it out is held.
       */
      readonly remote?: boolean;
    };

export type BotActionCategory = "delete" | "spend";

export type BotActionDecision =
  | { readonly decision: "allow" }
  | {
      readonly decision: "hold";
      readonly category: BotActionCategory;
      readonly ruleId: string;
      readonly summary: string;
    };

/**
 * Held names map to their rule here. A subtask thread (`fleet_task_create`) and a task started in
 * another environment (`delegate_task`) have no lineage to the bot, so the bot would borrow them
 * to run what the guard holds. A local child names the bot as its parent, so it is not held.
 */
const T3_TOOL_RULES: Record<
  string,
  {
    readonly category: BotActionCategory;
    readonly ruleId: string;
    readonly description: string;
    /** Held only when the call leaves this environment, or when that is not known. */
    readonly onlyRemote?: true;
  }
> = {
  t3_project_delete: {
    category: "delete",
    ruleId: "t3-project-delete",
    description: "Our own destructive tool",
  },
  fleet_task_create: {
    category: "spend",
    ruleId: "t3-fleet-task-create",
    description: "Our own tool that starts a fleet subtask",
  },
  delegate_task: {
    category: "spend",
    ruleId: "t3-delegate-remote",
    description: "Our own tool that starts a task in another environment",
    onlyRemote: true,
  },
};

/** Our own MCP tools that always need a maintainer. Renaming one must fail a test. */
export const BOT_HELD_T3_TOOL_NAMES: ReadonlyArray<string> = Object.keys(T3_TOOL_RULES);

const MAX_WRAPPER_DEPTH = 5;
const MAX_SEGMENTS = 200;
const SUMMARY_LIMIT = 120;

type Hold = Extract<BotActionDecision, { decision: "hold" }>;

const ALLOW: BotActionDecision = { decision: "allow" };

function hold(
  category: BotActionCategory,
  ruleId: string,
  description: string,
  segment: string,
): Hold {
  const text = segment.replace(/\s+/gu, " ").trim();
  const shown = text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT)}...` : text;
  return { decision: "hold", category, ruleId, summary: `${description}: ${shown}` };
}

export function classifyBotAction(action: BotAction): BotActionDecision {
  switch (action.kind) {
    case "shell":
      return classifyShellCommand(action.command, 0) ?? ALLOW;
    case "mcp":
      return classifyMcpTool(action.tool) ?? ALLOW;
    case "t3-tool": {
      const rule = Object.hasOwn(T3_TOOL_RULES, action.name)
        ? T3_TOOL_RULES[action.name]
        : undefined;
      if (rule === undefined) return ALLOW;
      if (rule.onlyRemote === true && action.remote === false) return ALLOW;
      return hold(rule.category, rule.ruleId, rule.description, action.name);
    }
  }
}

const MCP_DELETE_WORDS =
  /^(?:delete[sd]?|deleting|destroy(?:s|ed|ing)?|drop(?:s|ped|ping)?|purge[sd]?|purging)$/u;
const MCP_SPEND_WORDS =
  /^(?:purchase[sd]?|purchasing|checkouts?|payments?|subscribe[sd]?|subscribing|billing|charge[sd]?|charging|orders?|ordered|ordering|buy(?:s|ing)?)$/u;

function toolNameWords(tool: string): string[] {
  return tool
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
}

function classifyMcpTool(tool: string): Hold | null {
  for (const word of toolNameWords(tool)) {
    if (MCP_DELETE_WORDS.test(word)) {
      return hold("delete", "mcp-delete-verb", "Third-party tool that deletes", tool);
    }
    if (MCP_SPEND_WORDS.test(word)) {
      return hold("spend", "mcp-spend-verb", "Third-party tool that spends", tool);
    }
  }
  return null;
}

const SHELL_PROGRAMS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);
const POWERSHELL_PROGRAMS = new Set(["pwsh", "powershell"]);
const SQL_CLIENT_PROGRAMS = new Set(["psql", "sqlite3", "mysql", "mariadb"]);
const CLOUD_CLI_PROGRAMS = new Set(["aws", "gcloud", "az", "doctl", "hcloud", "fly", "flyctl"]);

/** Wrapper programs and the options of theirs that consume the next token. */
const WRAPPERS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-U", "-T", "-R"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  command: new Set(),
  builtin: new Set(),
  exec: new Set(["-a"]),
  time: new Set(["-f", "-o"]),
  nohup: new Set(),
  nice: new Set(["-n"]),
  xargs: new Set(["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"]),
  call: new Set(),
  start: new Set(),
  "&": new Set(),
};

const SQL_DESTRUCTIVE = /\b(?:drop|truncate)\s+(?:table|database|schema|view|index|trigger)\b/iu;

function programName(token: string): string {
  const base = token.replace(/\\/gu, "/").split("/").pop() ?? token;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, "");
}

function isOption(token: string): boolean {
  return token.length > 1 && token.startsWith("-");
}

function shortFlags(options: ReadonlyArray<string>): string {
  return options
    .filter((option) => isOption(option) && !option.startsWith("--"))
    .map((option) => option.slice(1))
    .join("");
}

function hasLongOption(options: ReadonlyArray<string>, name: string): boolean {
  return options.some((option) => option === name || option.startsWith(`${name}=`));
}

function splitOptionsAndOperands(args: ReadonlyArray<string>): {
  readonly options: string[];
  readonly operands: string[];
} {
  const options: string[] = [];
  const operands: string[] = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (afterDoubleDash) operands.push(arg);
    else if (arg === "--") afterDoubleDash = true;
    else if (isOption(arg)) options.push(arg);
    else operands.push(arg);
  }
  return { options, operands };
}

function escapesCwdOrGlob(target: string): boolean {
  if (/[*?[\]{}$`]/u.test(target)) return true;
  if (/^(?:[/\\~]|[A-Za-z]:)/u.test(target)) return true;
  if (target === "." || target === "./" || target === ".\\") return true;
  return target.split(/[/\\]/u).includes("..");
}

function naiveTokens(segment: string): string[] {
  return segment.split(/\s+/u).filter((token) => token.length > 0);
}

function classifyShellCommand(command: string, depth: number): Hold | null {
  if (depth > MAX_WRAPPER_DEPTH) {
    return hold("delete", "shell-wrapper-depth", "Shell wrappers nested too deep", command);
  }
  let remaining: string | null = command.trim();
  let previousSeparator: string | null = null;
  let sqlClientSeen = false;
  for (let count = 0; remaining !== null && remaining.length > 0; count += 1) {
    if (count >= MAX_SEGMENTS) {
      return hold("delete", "shell-too-long", "Command has too many segments", command);
    }
    const split = splitFirstShellCommand(remaining);
    const segment = split.firstCommand;
    const found = classifySegment(segment, previousSeparator, depth);
    if (found === "sql") sqlClientSeen = true;
    else if (found !== null) return found;
    for (const inner of embeddedCommands(segment)) {
      const innerFound = classifyShellCommand(inner, depth + 1);
      if (innerFound !== null) return innerFound;
    }
    previousSeparator = split.separator;
    if (split.remainingCommand === null || split.remainingCommand.length >= remaining.length) {
      break;
    }
    remaining = split.remainingCommand;
  }
  // A heredoc body is dropped from the segments, so scan the whole text once a
  // SQL client shows up.
  if (sqlClientSeen) return sqlHold(command);
  return null;
}

function sqlHold(text: string): Hold | null {
  if (SQL_DESTRUCTIVE.test(text)) {
    return hold("delete", "sql-drop-truncate", "SQL client runs DROP or TRUNCATE", text);
  }
  for (const statement of text.split(";")) {
    if (/\bdelete\s+from\b/iu.test(statement) && !/\bwhere\b/iu.test(statement)) {
      return hold("delete", "sql-delete-no-where", "SQL client runs DELETE without WHERE", text);
    }
  }
  return null;
}

/** Command substitutions run before their line does, so classify them on their own. */
function embeddedCommands(segment: string): string[] {
  const inner: string[] = [];
  for (const match of segment.matchAll(/\$\(([^()]*)\)/gu)) inner.push(match[1]!);
  for (const match of segment.matchAll(/`([^`]*)`/gu)) inner.push(match[1]!);
  return inner;
}

/** Returns a hold, "sql" when a SQL client appears (checked on the whole text), or null. */
function classifySegment(
  segment: string,
  previousSeparator: string | null,
  depth: number,
): Hold | "sql" | null {
  if (/\b[sr]k_live_[A-Za-z0-9]+/u.test(segment)) {
    return hold("spend", "stripe-live", "Live Stripe key in use", segment);
  }
  let tokens = tokenizeShellCommand(segment) ?? naiveTokens(segment);
  tokens = stripPrefixes(tokens);
  const first = tokens[0];
  if (first === undefined) return null;
  const program = programName(first);
  const args = tokens.slice(1);

  if (program === "eval")
    return hold("delete", "shell-eval", "eval runs text we cannot read", segment);

  if (SHELL_PROGRAMS.has(program)) {
    const payload = shellCPayload(args);
    if (payload !== null) return classifyShellCommand(payload, depth + 1);
    const piped = previousSeparator !== null && /^\|(?!\|)/u.test(previousSeparator);
    if (piped || args.some((arg) => arg.startsWith("<<"))) {
      return hold("delete", "pipe-to-shell", "Script piped into a shell", segment);
    }
    return null;
  }
  if (POWERSHELL_PROGRAMS.has(program)) {
    const payload = powerShellPayload(args);
    return payload === null ? null : classifyShellCommand(payload, depth + 1);
  }
  if (program === "cmd") {
    const index = args.findIndex((arg) => /^\/[ck]$/iu.test(arg));
    return index === -1 ? null : classifyShellCommand(args.slice(index + 1).join(" "), depth + 1);
  }

  if (SQL_CLIENT_PROGRAMS.has(program)) return "sql";
  if (program === "python" || program === "python3" || program === "py") {
    return inlineScript(args, ["-c"], segment);
  }
  if (program === "node" || program === "nodejs") {
    return inlineScript(args, ["-e", "--eval", "-p", "--print"], segment);
  }
  if (CLOUD_CLI_PROGRAMS.has(program)) return cloudCli(args, segment);

  switch (program) {
    case "rm":
      return rm(args, segment);
    case "rd":
    case "rmdir":
    case "del":
    case "erase":
    case "ri":
    case "remove-item":
      return windowsDelete(args, segment);
    case "git":
      return git(args, segment);
    case "gh":
      return gh(args, segment);
    case "curl":
    case "wget":
      return httpDelete(args, segment);
    case "docker":
    case "podman":
      return docker(args, segment);
    case "kubectl":
      return args.some((arg) => arg === "delete")
        ? hold("delete", "kubectl-delete", "kubectl delete", segment)
        : null;
    case "terraform":
    case "tofu":
      return args[0] === "destroy" || (args[0] === "apply" && args.includes("-destroy"))
        ? hold("delete", "terraform-destroy", "terraform destroy", segment)
        : null;
    case "stripe":
      return args.includes("--live")
        ? hold("spend", "stripe-live", "Live Stripe call", segment)
        : null;
    case "format":
      return hold("delete", "disk-format", "Formats a disk", segment);
    case "dd":
      return args.some((arg) => arg.startsWith("of="))
        ? hold("delete", "disk-dd-of", "dd writes to a target", segment)
        : null;
    default:
      if (program === "mkfs" || program.startsWith("mkfs.")) {
        return hold("delete", "disk-format", "Makes a filesystem", segment);
      }
      return null;
  }
}

/** Drops leading VAR=value assignments and transparent wrappers such as sudo and env. */
function stripPrefixes(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
      continue;
    }
    const valueOptions = WRAPPERS[programName(token)];
    if (valueOptions === undefined) break;
    index += 1;
    while (index < tokens.length && isOption(tokens[index]!)) {
      index += valueOptions.has(tokens[index]!) ? 2 : 1;
    }
  }
  return tokens.slice(index);
}

function shellCPayload(args: ReadonlyArray<string>): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!isOption(arg)) return null;
    if (arg === "-o" || arg === "-O" || arg === "--rcfile" || arg === "--init-file") {
      index += 1;
    } else if (arg === "--command" || /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg)) {
      return args[index + 1] ?? "";
    }
  }
  return null;
}

function powerShellPayload(args: ReadonlyArray<string>): string | null {
  const index = args.findIndex((arg) => /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/iu.test(arg));
  return index === -1 ? null : args.slice(index + 1).join(" ");
}

function inlineScript(
  args: ReadonlyArray<string>,
  flags: ReadonlyArray<string>,
  segment: string,
): Hold | null {
  const index = args.findIndex((arg) => flags.includes(arg));
  if (index === -1) return null;
  const code = args.slice(index + 1).join(" ");
  return /(?:rmtree|rmSync|unlink|DROP\s+TABLE)/iu.test(code)
    ? hold("delete", "script-inline-delete", "Inline script deletes", segment)
    : null;
}

function rm(args: ReadonlyArray<string>, segment: string): Hold | null {
  const { options, operands } = splitOptionsAndOperands(args);
  const flags = shortFlags(options);
  const recursive = /[rR]/u.test(flags) || hasLongOption(options, "--recursive");
  const force = flags.includes("f") || hasLongOption(options, "--force");
  if (!recursive || !force) return null;
  // No operands means the targets arrive on stdin (xargs), which we cannot see.
  if (operands.length === 0 || operands.some(escapesCwdOrGlob)) {
    return hold(
      "delete",
      "rm-recursive-force",
      "rm -rf outside the working directory or with a wildcard",
      segment,
    );
  }
  return null;
}

const PS_RECURSE = /^-rec(?:u(?:r(?:s(?:e)?)?)?)?$/iu;
const PS_PATH = /^-(?:pa(?:t(?:h)?)?|l(?:i(?:t\w*)?|p))$/iu;
const PS_VALUE_OPTIONS = /^-(?:fi\w*|inc\w*|exc\w*|cr\w*|st\w*)$/iu;
const CMD_SWITCH = /^\/[A-Za-z?](?::.*)?$/u;

/** Remove-Item, ri, rd, rmdir, del and erase: recursive deletes held like rm -rf. */
function windowsDelete(args: ReadonlyArray<string>, segment: string): Hold | null {
  let cmdRecurse = false;
  let psRecurse = false;
  const targets: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (CMD_SWITCH.test(arg)) {
      if (/^\/s$/iu.test(arg)) cmdRecurse = true;
    } else if (isOption(arg)) {
      const [name = "", attached] = arg.split(/:(.*)/su);
      if (PS_RECURSE.test(name)) psRecurse = true;
      else if (PS_PATH.test(name)) {
        const value = attached ?? args[++index];
        if (value !== undefined) targets.push(...value.split(","));
      } else if (PS_VALUE_OPTIONS.test(name) && attached === undefined) index += 1;
    } else {
      targets.push(...arg.split(","));
    }
  }
  if (!cmdRecurse && !psRecurse) return null;
  if (targets.length > 0 && !targets.some(escapesCwdOrGlob)) return null;
  return cmdRecurse
    ? hold("delete", "cmd-delete-recurse", "rd or del /s outside the working directory", segment)
    : hold(
        "delete",
        "powershell-remove-recurse",
        "Remove-Item -Recurse outside the working directory",
        segment,
      );
}

function git(args: ReadonlyArray<string>, segment: string): Hold | null {
  let index = 0;
  while (index < args.length && isOption(args[index]!)) {
    index += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[index]!) ? 2 : 1;
  }
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  const { options, operands } = splitOptionsAndOperands(rest);
  const flags = shortFlags(options);
  switch (subcommand) {
    case "push": {
      const risky =
        /[fd]/u.test(flags) ||
        options.some(
          (option) =>
            option === "--force" ||
            option.startsWith("--force-with-lease") ||
            option === "--mirror" ||
            option === "--delete",
        ) ||
        operands.some((operand) => /^:[^\s:]/u.test(operand) || /^\+[^\s]/u.test(operand));
      return risky
        ? hold("delete", "git-push-destructive", "git push that rewrites or deletes", segment)
        : null;
    }
    case "branch":
      return flags.includes("D") ||
        ((flags.includes("d") || hasLongOption(options, "--delete")) &&
          (flags.includes("f") || hasLongOption(options, "--force")))
        ? hold("delete", "git-branch-force-delete", "git branch -D", segment)
        : null;
    case "reset":
      return hasLongOption(options, "--hard")
        ? hold("delete", "git-reset-hard", "git reset --hard", segment)
        : null;
    case "clean":
      return flags.includes("f") && /[xX]/u.test(flags)
        ? hold(
            "delete",
            "git-clean-force",
            "git clean -fx or -fX also removes ignored files",
            segment,
          )
        : null;
    case "filter-repo":
    case "filter-branch":
      return hold("delete", "git-filter-repo", "Rewrites repository history", segment);
    default:
      return null;
  }
}

const HTTP_DELETE = /^(?:-X)?DELETE$/iu;

function gh(args: ReadonlyArray<string>, segment: string): Hold | null {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-R" || arg === "--repo") index += 1;
    else if (!isOption(arg)) positional.push(arg);
  }
  const [group, verb] = positional;
  if ((group === "repo" || group === "release" || group === "issue") && verb === "delete") {
    return hold("delete", "gh-delete", `gh ${group} delete`, segment);
  }
  if (group !== "api") return null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const method = /^-X(.+)$/u.exec(arg)?.[1] ?? /^--method=(.+)$/u.exec(arg)?.[1];
    const next = arg === "-X" || arg === "--method" ? args[index + 1] : undefined;
    if ((method ?? next)?.toUpperCase() === "DELETE") {
      return hold("delete", "gh-api-delete", "gh api with DELETE", segment);
    }
  }
  if (positional.slice(1).some((path) => /billing|copilot[\w/.-]*seats/iu.test(path))) {
    return hold("spend", "gh-api-billing", "gh api on billing or Copilot seats", segment);
  }
  return null;
}

function httpDelete(args: ReadonlyArray<string>, segment: string): Hold | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value =
      arg === "-X" || arg === "--request"
        ? args[index + 1]
        : (/^-X(.+)$/u.exec(arg)?.[1] ??
          /^--request=(.+)$/u.exec(arg)?.[1] ??
          /^--method=(.+)$/u.exec(arg)?.[1]);
    if (value !== undefined && HTTP_DELETE.test(value)) {
      return hold("delete", "http-delete", "HTTP DELETE request", segment);
    }
  }
  return null;
}

function docker(args: ReadonlyArray<string>, segment: string): Hold | null {
  const positional = args.filter((arg) => !isOption(arg));
  const [group, verb] = positional;
  if (group === "volume" && (verb === "rm" || verb === "remove" || verb === "prune")) {
    return hold("delete", "docker-volume-delete", "docker volume removal", segment);
  }
  if (group === "system" && verb === "prune") {
    return hold("delete", "docker-system-prune", "docker system prune", segment);
  }
  return null;
}

const CLOUD_SPEND_VERB = /^(?:create|create-[\w-]+|run-instances|scale|scale-[\w-]+)$/u;

function cloudCli(args: ReadonlyArray<string>, segment: string): Hold | null {
  const positional = args.filter((arg) => !isOption(arg));
  if (positional[0] === "s3") {
    const recursive = args.includes("--recursive");
    if (positional[1] === "rb" || (positional[1] === "rm" && recursive)) {
      return hold("delete", "aws-s3-delete", "aws s3 rm --recursive or rb", segment);
    }
  }
  return args.some((arg) => !isOption(arg) && CLOUD_SPEND_VERB.test(arg))
    ? hold("spend", "cloud-create", "Cloud CLI creates or scales a resource", segment)
    : null;
}
