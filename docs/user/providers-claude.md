# Claude

Fleet ADE uses Claude Code's login and configuration. Start with the default agent
for one account; [agent setup](./install.md#agents) covers installation and
shared agent settings.

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. On that computer,
create the second login:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another Claude agent in **Settings > Agents**:

| Agent           | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this agent will not find them.

Check the account reported in agent settings after signing in. Existing
threads can switch only between Claude agents with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

For presets that differ only in API keys or endpoints, use the agent's
**Environment variables**. Variable assignments do not belong in **Launch arguments**.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the computer running Fleet ADE. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and PR descriptions. On a remote connection,
Fleet ADE uses the Claude configuration on the connected computer.

## Compact long conversations

Set **Auto-compact after** in the Claude agent settings to an integer between
`100000` and `1000000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see context usage, see
[commands and skills](./composer.md#commands-and-skills).

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Compact idle threads** in **Settings > Agents > Advanced** controls this for threads
over 200,000 tokens. Each Claude agent's settings can override it:

- **When you return** shows the **Compact** chip described above. This is the default.
- **Before the cache expires (beta)** tries to compact an idle thread shortly before its
  prompt cache expires, while the history is still cached.
  The compaction appears in the thread as a `/compact` turn sent by Fleet ADE.
  If the window is missed, such as when you enable this mode after the cache has
  expired or the server restarts before compaction runs, it falls back to
  **When you return**. Switch the chip to **Keep** to keep the full history for that message.
- **Never** skips idle compaction and Claude's resume prompt. **Auto-compact after**
  still applies, and you can still compact by hand.

## Usage limits

If your Claude subscription runs out of usage mid-turn, the thread shows which
limit was reached and the remaining wait when Claude provides a reset time.
Claude Code holds the turn until that window reopens, so it can keep showing as
working. Wait for the reset, or stop the turn and continue later. The warning's
timestamp shows when the displayed wait started.

## Skills

Claude skills come from the config directory's `skills` folder and the project's
`.claude/skills` folder. If both define the same name, the config-directory copy
wins. Skills disabled in Claude's settings do not appear in the composer.

Use `$` in the composer to select a skill. Enabled installed Claude plugins,
and plugins synced from your claude.ai account, also contribute skills under
names such as `plugin:review`. Skills marked `disable-model-invocation` can
still be started by you. Invoke those one per message: Claude directly runs only
the last named skill and may try to start earlier ones through its Skill tool,
which refuses skills reserved for manual invocation.

## Task lists

To show Claude task lists in the web and desktop apps, add
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Environment variables** in the Claude agent
settings in **Settings > Agents**. Each update shows as a Tasks
row in the thread; open it to see every step.

## Claude in Chrome

Claude threads can use the Claude in Chrome extension, which works in your own
Chrome with its sign-ins. Fleet ADE sessions load it only when asked: add `--chrome`
to **Launch arguments** in the Claude agent's settings in **Settings > Agents**.
It applies to sessions that start after you save. Set up the extension as you would
for Claude Code first; see Claude Code's [Chrome guide](https://code.claude.com/docs/en/chrome).

The agent must be signed in with `/login` on a direct Anthropic plan. Agents
that use an API key or a `claude setup-token` token don't get it, even with
`--chrome`, and neither do third-party providers such as Amazon Bedrock. Claude Code
doesn't support it in WSL.

## Use Claude through a compatible endpoint

Use this when you have an address that speaks the Anthropic Messages API, such as
a provider's relay, but no Claude login. Claude Code then sends its requests there
and nothing is counted against a Claude plan. Fleet ADE passes the address and key
straight through; it does not translate between protocols, so an endpoint that only
speaks the OpenAI API will not work.

In **Settings → Agents**, add a Claude agent and choose **Through a compatible
endpoint**. Enter the address, usually without a trailing `/v1`, and the key, which is required. Use
**Test** before you save. For a remote computer, select it first and set the
endpoint up there: each computer keeps its own.

The key is sent as a bearer token (`ANTHROPIC_AUTH_TOKEN`). An endpoint that reads
only an `x-api-key` header is not supported by this form; use the agent's
**Environment variables** with `ANTHROPIC_API_KEY` instead.

The key stays on the computer that runs Fleet ADE for that agent. It is not shown
again after saving and is not sent to your browser. The agent ignores any Claude login, API key, or
cloud-provider setting from your environment, so they cannot
send its traffic elsewhere.

The model picker still lists Claude's built-in models. Add the model names your
endpoint serves under the agent's **Models**, and map the Claude aliases with
`ANTHROPIC_DEFAULT_*_MODEL` in **Environment variables** if you want them to
resolve to those names. **Test** does not check that a model exists. A thread
started through one endpoint cannot be resumed through another: after you add, change, or
remove the endpoint on an existing Claude agent, its older threads open a new session
with a handover on their next message.

## OpenRouter

Create a Claude agent with its own config directory, such as
`~/.claude_openrouter`, and keep **Binary path** set to `claude`. In that agent's
**Environment variables**, use:

| Variable               | Value                                     |
| ---------------------- | ----------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`               |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key, marked Sensitive |
| `ANTHROPIC_API_KEY`    | An explicitly empty value                 |

If that Claude config directory has a cached Anthropic login, run `/logout` in a
Claude Code session using that directory before starting the router setup. Cached
login credentials can conflict with the router token.

Select the model you want in Fleet ADE. For an OpenRouter model outside the built-in
list, open that Claude agent in **Settings > Agents** and add its full model
ID with **Add custom model**. Then select it in the composer model picker.
`ANTHROPIC_DEFAULT_*_MODEL` variables map Claude Code aliases such as `sonnet`; they
do not replace the explicit model ID selected in Fleet ADE. Custom models may have
fewer effort, thinking, or context controls than built-in models.

Verify the model used in OpenRouter's activity dashboard. For current compatibility
requirements, use the
[OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration).

## Other routers

A local router uses an ordinary Claude agent. Give it a separate
config directory and put the router's endpoint and credential variables in that
agent's **Environment variables**. The router must run where that computer
can reach it. Follow the [Claude Code Router instructions](https://github.com/musistudio/claude-code-router)
for its installation and routing configuration.
