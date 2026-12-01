import { assert, describe, it } from "@effect/vitest";
import { classifyBotAction } from "@t3tools/provider-core/server/botActionPolicy";

import { codexCommandText, codexMcpToolApproval, isCodexT3McpServer } from "./CodexBotActions.ts";

describe("codexCommandText", () => {
  it("passes a command string through as Codex sent it", () => {
    const command = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'git status'`;
    assert.equal(codexCommandText(command), command);
  });

  it.each([
    { argv: ["git", "status"], text: "git status" },
    {
      argv: ["bash", "-lc", "git push --force origin x"],
      text: "bash -lc 'git push --force origin x'",
    },
    { argv: ["echo", "it's"], text: "echo 'it'\\''s'" },
    { argv: ["rm", "-rf", "/tmp/a dir"], text: "rm -rf '/tmp/a dir'" },
  ])("puts an argument array back as the shell would read it: $text", ({ argv, text }) => {
    assert.equal(codexCommandText(argv), text);
  });

  it.each([
    { argv: ["git", "push", "--force", "origin", "x"], decision: "hold" },
    { argv: ["bash", "-lc", "git push --force origin x"], decision: "hold" },
    { argv: ["bash", "-lc", "git status"], decision: "allow" },
    { argv: ["git", "status"], decision: "allow" },
  ])("gives the classifier a command it reads the same way: $argv", ({ argv, decision }) => {
    const text = codexCommandText(argv);
    assert.isDefined(text);
    assert.equal(classifyBotAction({ kind: "shell", command: text ?? "" }).decision, decision);
  });

  it.each([undefined, null, "", "   ", []])("reads nothing from %j", (command) => {
    assert.isUndefined(codexCommandText(command));
  });
});

describe("codexMcpToolApproval", () => {
  it("reads the server and the tool of a tool approval", () => {
    assert.deepEqual(
      codexMcpToolApproval({
        serverName: "github",
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "delete_repository" },
      }),
      { server: "github", tool: "delete_repository" },
    );
  });

  it("keeps an approval that names no tool, so the caller refuses it", () => {
    assert.deepEqual(
      codexMcpToolApproval({
        serverName: "github",
        _meta: { codex_approval_kind: "mcp_tool_call" },
      }),
      { server: "github", tool: undefined },
    );
  });

  it.each([
    { name: "no metadata", meta: undefined },
    { name: "null metadata", meta: null },
    { name: "another kind of approval", meta: { codex_approval_kind: "something_else" } },
    { name: "a form the server asks the user", meta: { persist: ["session"] } },
  ])("does not take $name for a tool approval", ({ meta }) => {
    assert.isUndefined(codexMcpToolApproval({ serverName: "github", _meta: meta }));
  });
});

describe("isCodexT3McpServer", () => {
  it.each([
    { server: "t3-code", hasT3Mcp: true, ours: true },
    { server: "t3-code-direct", hasT3Mcp: true, ours: true },
    // Without our registration the name is a user's server that happens to be called the same.
    { server: "t3-code", hasT3Mcp: false, ours: false },
    { server: "t3-code-direct", hasT3Mcp: false, ours: false },
    { server: "t3-code-extra", hasT3Mcp: true, ours: false },
    { server: "T3-CODE", hasT3Mcp: true, ours: false },
    { server: "github", hasT3Mcp: true, ours: false },
  ])("$server with T3 server $hasT3Mcp", ({ server, hasT3Mcp, ours }) => {
    assert.equal(isCodexT3McpServer(server, hasT3Mcp), ours);
  });
});
