# Install Fleet ADE

Fleet ADE runs coding agents on your computer and lets you control them from its
desktop or web app. Set up the computer where the agents will work first.

## Requirements

You need an installed, authenticated agent before starting a thread. You can
launch Fleet ADE and configure agents afterwards.

## Command line

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

This installs the `t3` binary to `~/.local/bin`. If that folder is not on your
`PATH` yet, the installer says so and, for zsh, bash on Linux, and fish, prints
a command to add it. On Windows, `t3` works in the same PowerShell window right
away; add the folder to your `PATH` for new windows. If a `t3` that the
installer or the desktop app did not create is already there, it leaves that
one alone and stops. Set `T3CODE_CHANNEL=nightly` to install the nightly train, or
`T3CODE_VERSION` to pin an exact version.

| Task                                              | Command                                                                 |
| ------------------------------------------------- | ----------------------------------------------------------------------- |
| Start the background service and open the web app | `t3`                                                                    |
| Start the background service without a browser    | `t3 serve`                                                              |
| Use it from your other devices                    | `t3 up` ([details](./remote-access.md))                                 |
| Keep it running in the background                 | `t3 service install` ([details](./background-service.md))               |
| Move to another release                           | install that release, then `t3 service install`                         |
| Reclaim database space                            | `t3 doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                                   | `t3 uninstall`                                                          |

Run `t3 help` or `t3 --help` for the full reference. To start in a new working
directory, use an explicit path such as `t3 ./my-project`. A bare directory name
is accepted only if it already exists.

If `t3` or `t3 start` reports an already running background service, connect to that service
instead. Stop it before starting a replacement, or use a different `--base-dir`
for an independent service.

To try Fleet ADE once without installing it, run `npx t3@latest` instead (needs
Node.js for `npx`). It offers to install the `t3` command first. If you say no,
it asks again at the next minor release, and `npx t3 install` installs it later.
`npx t3` always runs the version npm picked, even when a `t3` is installed. On
the nightly train, run your installed `t3` (for example `t3 serve`), not
`npx t3`, which runs the latest stable release.

### Intel Macs

There is no `t3` executable for Intel Macs (the desktop app is available). To
run a background service there, build it from source with `vp`, which provides the Node version it needs
([Install vp](../operations/development.md#first-checkout)):

```bash
git clone https://github.com/thoerwink8/fleet-ade
cd fleet-ade && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

The background service does not apply to a server run this way; update it
with `git pull` and a rebuild.

## Desktop app

Download a release from [GitHub Releases](https://github.com/thoerwink8/fleet-ade/releases),
or use a package manager:

| Platform        | Install                         |
| --------------- | ------------------------------- |
| Windows         | `winget install T3Tools.T3Code` |
| Windows (Scoop) | `scoop install extras/t3code`   |
| macOS           | `brew install --cask t3-code`   |

### Closing the window

On Windows, and on Linux desktops that have a tray, closing the window keeps
Fleet ADE running in the system tray. The server on that computer keeps listening and running turns carry on, so
phones and other computers stay connected. Click the tray icon, or choose
**Open** in its menu, to bring the window back. **Quit** in the tray menu, the
application menu, or the quit shortcut ends the app; if turns are running, it
lists the sessions it would interrupt and asks first.

To make closing the window quit instead, set **Settings → General → Close
window** to **Quit app**. Linux has a tray only when the desktop has a
status-icon area (a StatusNotifier host, for example KDE Plasma, or GNOME with
the AppIndicator extension); without one, closing the window quits. macOS keeps
its usual behavior: closing the window leaves the app running in the Dock.

### Starting at login

On Windows and macOS, turn on **Settings → General → Start at login** to have Fleet
ADE start when you log in to the computer. It starts without opening a window, so it
waits in the tray (Windows) or the Dock (macOS) while the server on that computer
keeps listening for phones and other computers. Starting this way does not connect to
other computers and does not start a new agent turn; click the tray or Dock icon to
open the window. If a Windows computer has no tray icon, the window opens as usual.

The switch shows what the system's startup list says: if you turn Fleet ADE off in
Windows Settings (Apps → Startup), Task Manager, or macOS System Settings (General →
Login Items), it shows as off here. It is not offered on Linux, in development
builds, or in the portable build, which can be moved or deleted.

### Nix (nixpkgs)

Fleet ADE is maintained in [nixpkgs](https://github.com/NixOS/nixpkgs/tree/nixos-unstable/pkgs/by-name/t3/t3code).
The command above installs from `nixos-unstable` and requires Nix 2.30 or later with
`nix-command` and `flakes` enabled. Launch the desktop app with `t3code-desktop`;
the package also includes the `t3` command.

On NixOS, you can instead add the package to your system configuration, using
a nixpkgs revision that includes `t3code`:

```nix
environment.systemPackages = [ pkgs.t3code ];
```

Apply the change with `sudo nixos-rebuild switch`. For Home Manager, add
`pkgs.t3code` to `home.packages` and run `home-manager switch`.

Update a profile installation with `nix profile upgrade t3code`. For NixOS or
Home Manager, update your configuration's nixpkgs input or channel and rebuild.
Nix manages both the desktop app and the bundled
`t3` command; use Nix to update them instead of the in-app updater.

### The `t3` command

The desktop app includes the `t3` command-line tool. A new install sets it up
on first launch; after an update, or any time, choose **Install** next to
**t3 command** in **Settings → Maintenance**. On macOS and Linux it adds a `t3` link
in `~/.local/bin` (or `~/bin`); on Windows it adds the app's command folder to
your `PATH`. Open a new terminal afterwards. If the folder is not on your
`PATH`, **Add to PATH** in **Settings → Maintenance** adds one
line to your shell's startup file. **Remove** takes it off, and the app does not
add it again. If you already have another `t3`, it stays as it is.

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → Connections** to run agents and projects
there. Install the agent CLIs inside that distro. Fleet ADE installs its own
background service runtime there automatically; the first launch after an app update can
take longer.

### Open a project from a terminal

With the desktop app already running on the same computer:

```bash
t3 app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `t3 app ../my-project`, to open another directory. It requires
the desktop app, so a standalone background service or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `t3 app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

Open the Fleet ADE web app in your phone's browser to connect to a background service on
another computer. Follow [remote access](./remote-access.md) to link it through
Tailscale, a local network, or a pairing link.

## Agents

Open **Settings → Agents** in the web or desktop app, select the computer,
and enable the agent you want. Installation, login, and configuration belong
to that computer, even when you connect from a phone or another
computer.

| Agent       | Install and authenticate                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. |
| Claude      | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`.                                                              |
| Grok Build  | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                        |
| Antigravity | Install and sign in with Google from Fleet ADE's agent settings.                                                                                          |

Agent CLIs must be on the background service's `PATH`. If Fleet ADE cannot find one, set its
**Binary path** in agent settings, especially when using a version manager.
Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

Fleet ADE warns when an agent version has known compatibility problems with your
release. Check **Settings → Agents** on that computer for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the agent's installer
on that computer. An unlisted version is unverified.

When an agent CLI is behind its latest release, its agent card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, mise, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or
the CLI's own update command when Fleet ADE cannot tell. Claude and Codex installs
Fleet ADE cannot identify stay manual: update them through the
installer you used. Fleet ADE runs `mise upgrade`
only for a tool your mise config requests as `latest` when the agent's binary
path is a mise shim or under the tool's `installs/<tool>/latest` link; update a
pinned version, or a path into one version's directory, through mise yourself.
Update a CLI installed with Nix through Nix.
Antigravity updates with Fleet ADE. Homebrew and Chocolatey installs
compare against the version their package manager offers, which can trail the
npm release; update Claude installed with Chocolatey through Chocolatey.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release Fleet ADE tested. When Fleet ADE finds a newer compatible
release, their setup in **Settings → Agents** offers an update.

Add another agent account for a separate account or configuration. Each
account can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, Fleet ADE does not display
their original values.

For agent-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), and
[Antigravity](./providers-antigravity.md).

### Grok and Claude MCP servers

Fleet ADE starts Grok with `GROK_CLAUDE_MCPS_ENABLED=false`, so Grok does not
import the MCP servers from `~/.claude.json`. To turn the import back on, add
`GROK_CLAUDE_MCPS_ENABLED=true` under **Environment variables** in the Grok agent
settings in **Settings → Agents**, on the computer that runs Grok. This variable
takes precedence over `[compat.claude] mcps` in Grok's own `config.toml`.

With the import on, Grok may again finish a reply without ending the turn. To use
those MCP tools in Grok, it is more reliable to add the servers to Grok's own
`config.toml`.

### Agent check timeouts

If an agent works in its CLI but Fleet ADE reports a timeout while checking it,
allow more time in the background service's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t3 serve
```

For a remote computer, set these on the computer running the background service.
Keep them in your launcher or service configuration to retain them across
updates, then restart the service. For systemd, add
`Environment=T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Agents can also
set their own overrides in Settings → Agents.

Each variable extends that agent's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Agents with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Agent               | Environment variable                   |
| ------------------- | -------------------------------------- |
| Codex               | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Antigravity         | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok                | `T3CODE_GROK_PROBE_TIMEOUT_MS`         |
| ACP Registry agents | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a computer available.
- [Updating Fleet ADE](./updating.md): update the app and connected background services.
