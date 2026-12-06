import { describe, expect, it } from "vite-plus/test";

import { scrubLocalPaths } from "./localPaths.ts";

describe("scrubLocalPaths", () => {
  it.each([
    [
      "Claude 无法完成认证。在 'D:\\frank\\my project' 中、并把 CLAUDE_CONFIG_DIR 设为 'C:\\Users\\a b\\.claude' 后运行",
      "Claude 无法完成认证。在 '<路径>' 中、并把 CLAUDE_CONFIG_DIR 设为 '<路径>' 后运行",
    ],
    ["Error: ENOENT open D:\\work\\app\\x.json, retry", "Error: ENOENT open <路径>, retry"],
    ["cwd=/home/dev/app/src failed", "cwd=<路径> failed"],
    ["see ~/.claude/settings.json (missing)", "see <路径> (missing)"],
    ["\\\\server\\share\\dir\\file.txt not found", "<路径> not found"],
    [
      "POST https://api.example.com/v1/messages returned 401",
      "POST https://api.example.com/v1/messages returned 401",
    ],
    ["relative src/index.ts:12 and api/home/x", "relative src/index.ts:12 and api/home/x"],
    ["open C:\\Users\\John Smith\\proj\\a.ts failed", "open <路径> failed"],
    ["read /Users/jane/Library/Application Support/Tool/log.txt now", "read <路径> now"],
    ["file:///Users/me/x.ts is kept", "file:///Users/me/x.ts is kept"],
    ["at D:\\app\\x.ts and then /usr/bin", "at <路径> and then /usr/bin"],
  ])("%s", (input, expected) => {
    expect(scrubLocalPaths(input)).toBe(expected);
  });
});
