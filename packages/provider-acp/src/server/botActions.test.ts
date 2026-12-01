import { assert, it } from "@effect/vitest";
import { classifyBotAction } from "@t3tools/provider-core/server/botActionPolicy";
import { shellCommand } from "./botActions.ts";

it("classifies literal terminal argument boundaries", () => {
  const action = (command: string, args: string[]) =>
    classifyBotAction({ kind: "shell", command: shellCommand(command, args) }).decision;
  assert.equal(action("git", ["push", "--force"]), "hold");
  assert.equal(action("bash", ["-c", "git push --force"]), "hold");
  assert.equal(action("git", ["push", "--for'ce"]), "allow");
  assert.equal(action("echo", ["ok;git", "push", "--force"]), "allow");
  assert.equal(action("bash", ["-c", "git push --force;git status"]), "hold");
  assert.equal(action("git", ["push", "--force origin"]), "allow");
  assert.equal(action("git", ["push", "--force'origin"]), "allow");
});
