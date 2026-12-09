import {
  CodexConfigImportError,
  type CodexConfigProvider,
  type ImportedCodexConfigProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isImportError = Schema.is(CodexConfigImportError);

/** What the list shows for one entry of the Codex config; the file's credential values never get here. */
export interface CodexConfigEntryView {
  readonly name: string;
  readonly address: string;
  readonly importable: boolean;
  /** Why Codex cannot use the entry, when it cannot. */
  readonly blocker: string | null;
  readonly keyNote: string;
  readonly headerNote: string | null;
}

export function describeCodexConfigEntry(entry: CodexConfigProvider): CodexConfigEntryView {
  const wireApi = entry.wireApi ?? "responses";
  const blocker =
    wireApi !== "responses"
      ? `Codex 用不了：接口协议是“${wireApi}”，Codex 只支持 responses。`
      : entry.baseUrl === undefined
        ? "无法导入：这一条没有接口地址。"
        : null;
  return {
    name: entry.name,
    address: entry.baseUrl ?? "没有接口地址",
    importable: blocker === null,
    blocker,
    keyNote: entry.hasExperimentalBearerToken
      ? "密钥：配置里有，导入后保存在这台电脑上，不会显示。"
      : entry.envKey !== undefined
        ? `密钥：来自环境变量 ${entry.envKey}。导入后只记下变量名，启动时从运行这个智能体的电脑上读取，需要先在那台电脑上设置它。`
        : "密钥：没有。",
    headerNote:
      entry.headerNames.length > 0
        ? `请求头：${entry.headerNames.join("、")}。写明的值会作为敏感请求头保存，来自环境变量的值不会带过来。`
        : null,
  };
}

const IMPORT_FAILURE_TEXT: Record<CodexConfigImportError["reason"], string> = {
  file_not_found: "这台电脑上没有 Codex 配置文件。",
  unreadable: "无法读取这台电脑上的 Codex 配置文件。",
  invalid_toml: "Codex 配置文件格式有误。",
  provider_not_found: "配置里已经没有这一条，请重新读取。",
  unsupported_wire_api: "Codex 用不了这个接口的协议。",
  missing_base_url: "这一条没有接口地址，无法导入。",
  invalid_base_url: "这一条的接口地址不能用，请检查配置。",
  instance_exists: "已有同编号的智能体，请到“身份”一步换一个编号。",
  instance_not_found: "找不到这个智能体。",
  save_failed: "无法保存新智能体。",
};

/** The server's error is English and for logs; the person reads this. */
export function describeCodexConfigImportFailure(error: unknown): string {
  if (!isImportError(error)) return "无法读取这台电脑上的 Codex 配置。";
  const base = IMPORT_FAILURE_TEXT[error.reason];
  const line = error.reason === "invalid_toml" ? /line (\d+)/.exec(error.detail)?.[1] : undefined;
  return line === undefined ? base : `${base}（第 ${line} 行附近）`;
}

/** What the toast says once the server has saved the agent. */
export function describeCodexConfigImported(result: ImportedCodexConfigProvider): string {
  const credential =
    result.credential === "saved"
      ? "密钥已保存在这台电脑上。"
      : result.credential === "environment"
        ? "只记下了密钥所在的环境变量名，启动时从这台电脑的环境变量里读取。"
        : "配置里没有密钥。";
  const skipped =
    result.skippedHeaderNames.length > 0
      ? `没有带过来的请求头：${result.skippedHeaderNames.join("、")}。`
      : "";
  return `${credential}${skipped}`;
}
