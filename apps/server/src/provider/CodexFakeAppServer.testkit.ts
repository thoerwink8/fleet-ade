/**
 * A Codex whose app-server answers as one that is not logged in (`requiresOpenaiAuth: true`, no
 * account), and writes down every request it was sent, one method per line.
 */
export const FAKE_APP_SERVER = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.1.0\n");
  process.exit(0);
}
const log = process.env.FAKE_CODEX_LOG;
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\n");
appendFileSync(log, "ARGS " + args.join(" ") + "\n");
const answers = {
  initialize: () => ({
    userAgent: "codex-cli/0.1.0 (test)",
    codexHome: process.env.FAKE_CODEX_HOME,
    platformFamily: "unix",
    platformOs: "linux",
  }),
  "account/read": () => ({ account: null, requiresOpenaiAuth: true }),
  "model/list": () => ({
    data: [
      {
        id: "gpt-fake",
        model: "gpt-fake",
        displayName: "GPT Fake",
        description: "",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
      },
    ],
    nextCursor: null,
  }),
  "skills/list": (params) => ({
    data: [
      {
        cwd: params.cwds[0],
        errors: [],
        skills: [
          {
            name: "fake-skill",
            description: "A skill",
            enabled: true,
            path: "/fake/SKILL.md",
            scope: "user",
          },
        ],
      },
    ],
  }),
  "config/read": () => ({ config: {}, origins: {}, layers: null }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) return;
  appendFileSync(log, "REQUEST " + message.method + "\n");
  if (message.id === undefined) return;
  const answer = answers[message.method];
  if (answer === undefined) {
    process.stdout.write(
      JSON.stringify({ id: message.id, error: { code: -32601, message: "not supported" } }) + "\n",
    );
    return;
  }
  reply(message.id, answer(message.params ?? {}));
});
`;
