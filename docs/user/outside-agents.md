# Outside agents

Agents that Fleet ADE did not start can work with a computer through its MCP
server. They can read projects and threads, start and message threads, and
check which agents and models are available. This covers Claude Code or
Codex in your own terminal, ChatGPT, and bots that support MCP. Each agent signs
in once, and you choose what it may do.

## Add Fleet ADE to an assistant app

Open the command palette (`Cmd/Ctrl+K`) and choose **Use Fleet ADE in another
app (MCP)**, or use the button in **Settings → Connections**. Pick the
app and follow the step for that app. Assistants like
Poke and Claude run in the cloud, so the wizard first asks you to sign in and
turn it on for that computer. To reach your other computers through the same
connection, [link them](./remote-access.md#link-another-computer).

When the app opens the sign-in page, choose what it may do and approve with
your session. On an older background service, the wizard asks for the
level and gives you a code to paste instead. A code works once, for 5 minutes,
and approves only that level.

For an app that is not listed, choose **Something else…**, add a remote MCP
server with OAuth in that app, and paste the URL. Apps that require their own
client ID cannot connect.

## Get the MCP URL

In **Settings → Connections**, open a saved computer's menu and choose
**Copy MCP URL**. The URL is the computer's address followed by `/mcp`, for
example:

```text
https://<computer-address>/mcp
```

When the computer is reached through a saved route, the copied URL uses that
route, which agents can reach wherever that route is available. Otherwise it
uses the route this device is connected over, so an agent on the same device can
reach it.

- **An agent on your own computers** can use `localhost` on that computer, a Tailscale
  HTTPS address, or any other `https` address. Signing in sends the agent's
  credentials to the computer, and agents only do that over `https` or to
  `localhost`. A plain-`http` LAN or Tailscale address, like
  `http://100.x.y.z:3773`, lets an agent find the computer but not finish
  signing in.
- **A hosted agent**, such as ChatGPT or a bot running in the cloud, must reach
  the computer from the internet. Use a public HTTPS route; a Tailscale
  address only works from your own tailnet.

## Approve a sign-in

The first time an agent connects, it opens a sign-in page. Approve the request
there, without sharing credentials with the agent. The page names the agent and
where its access goes:

A code from **Use Fleet ADE in another app (MCP)** already carries the level you
picked there. With another code, choose what the agent may do here: **Auto** is
selected by default. Approving without a code starts at **Read only**:

- **Read only** lets the agent read projects and threads and see
  the available agents and models. It cannot change anything.
- **Supervised** through **Full access** also let it start, message and stop
  threads in every project. A thread it starts or steers cannot run with more
  permissions than the mode you chose.

## What outside agents can call

Some tools only work for an agent running inside a Fleet ADE thread, because they act
as that thread: subagents, secret requests, rendered HTML,
and worktree handoff. They still appear in an outside agent's tool
list, but calling one returns an error saying it needs an agent running inside
Fleet ADE.

- To hand off work, start a thread with `t3_thread_launch`, then follow it with
  `t3_thread_wait` or `t3_thread_read`, instead of `create_threads` or
  `delegate_task`.
- Tools that default to the caller's own project or thread need an explicit
  `projectId` or `threadId`.
- To list threads across projects, call `t3_thread_list` with
  `allProjects: true`, or use `t3_thread_search`.

## Claude Code

```sh
claude mcp add --transport http t3 https://<computer-address>/mcp
claude mcp login t3
```

`claude mcp login` opens the sign-in page in your browser. On a computer
without a browser, add `--no-browser`, open the printed URL elsewhere, and
paste the final URL back when asked. `claude mcp list` shows `t3` as connected
once you approve.

## Codex

```sh
codex mcp add t3 --url https://<computer-address>/mcp
codex mcp login t3
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it.
`codex mcp list` shows `t3` with OAuth once you approve.

## ChatGPT

Add the computer as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<computer-address>/mcp`, using a public
   HTTPS address ChatGPT can reach.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not
   need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give
it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself.
Agents without OAuth support cannot connect.

## Control an open window

In the window you want to control, open the command palette and search for
**Allow command-line control of this window**. Run the command again to revoke
access. Reloading or closing the window clears the grant.

On the computer running the background service, use `t3 ui clients` to see
window IDs and their permission status. With one allowed window, run:

```sh
t3 ui list
t3 ui run sidebar.toggle
t3 ui run open-settings --section general
t3 ui run rightPanel.toggle
t3 ui run terminal.toggle
t3 ui run commandPalette.toggle
t3 ui run thread.open --thread <thread-id>
t3 ui state
```

The window must stay open and allowed for a command to run. `rightPanel.toggle`
and `terminal.toggle` show or hide those panels; opening the terminal starts a
shell, exactly as its keyboard shortcut does. `commandPalette.toggle` opens or
closes the command palette. `thread.open` jumps to a thread the window already
knows about; pass `--environment` when the window is connected to more
than one environment. A thread the window does not know is left
unopened. `t3 ui list` shows what the window currently accepts.

To save a desktop window as a PNG, run `t3 ui screenshot --out <file>`. Only the
desktop app can do this; a web window cannot be captured. The `canCapture` field
in `t3 ui clients` shows which windows can. Images keep their aspect ratio and
fit within 1600 × 1600 pixels.

With several allowed windows, pass `--client <id>` to choose one.

While a window allows control, it shows a notice that the command line can control
it. Use its button, or the same command-palette command, to turn control off.

Agents running in a T3 thread reach the same window through the `t3_ui_clients`,
`t3_ui_list`, `t3_ui_state`, `t3_ui_run` and `t3_ui_screenshot` MCP tools. They follow
the same rules: only a window you allowed answers, and its notice stays visible.
Agents that connect from outside, such as ChatGPT, other MCP clients and linked
computers, cannot use these tools at any access level.

### Screenshot pages in a window of its own

No open window, no permission, and the web app works too: the command starts a
headless browser on this computer, signs it in with a link that only this run
holds, takes the shots, and closes it. Nothing you have open is touched. The
first run downloads the browser, as HTML previews do.

```sh
t3 ui screenshot --path /usage --width 820 --color-scheme dark --out usage.png
t3 ui shoot --plan site.json --out-dir shots
```

`--path` is an app route; `--height` defaults to 900, `--width` to 1440 and
`--color-scheme` to `light`. A plan lists pages, and optionally widths and color
schemes; each page is shot at every width in every scheme:

```json
{
  "paths": ["/usage", "/pull-requests", "/settings/general"],
  "widths": [1440, 820, 390],
  "colorSchemes": ["light", "dark"]
}
```

`shoot` writes one PNG per shot and a `manifest.json` beside them: for each shot
its page, size, scheme, file, the console errors and warnings the page logged,
and an `error` when the page could not be captured (the command then exits
non-zero). An agent in a T3 thread does the same with `t3_ui_shoot`, which takes
the plan and returns the manifest; the PNGs are kept for a day in the T3 home.
Only the command line on this computer and agents in your threads can do this.

## Scripts on the computer

On the computer that runs the background service, `t3 thread` uses the same tools
without a sign-in:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread show "$id"
t3 thread list
```

`.` means the project that contains the current folder, or a git worktree of
its repository; a project id also works. A new thread uses the project's
default model and permission mode, and runs in the project folder unless you
pass `--worktree <base-branch>`. `send` never interrupts: a busy thread gets
the message as its next turn. Pass `-` as the message to read it from stdin.

`--wait` prints the agent's reply. It exits 1 when the run fails or stops, and
2 when the agent waits for an answer you give in the app. Add `--json` for a
result that always includes the thread id.

## Remove an agent

Approved agents appear under **Settings → Connections** like other clients.
Revoke one there to cut off its access immediately. A sign-in lasts 30 days;
after that the agent asks you to approve it again.
