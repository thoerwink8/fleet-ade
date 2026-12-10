# Keybindings

Customize shortcuts in **Settings → General → Keybindings** on web and desktop. That page
also lists the command IDs and defaults available in your version.

## Composer controls

In **Settings → Threads → Send shortcut**, choose whether Enter sends, requires
`mod+Enter` for multiline prompts, or always requires `mod+Enter`. `Shift+Enter`
inserts a new line. This applies to the web and desktop composer at desktop widths.

**Follow-up behavior** chooses Queue or Steer while the agent runs. Use
`mod+Enter` to do the opposite for one message, even when the send shortcut
requires a modifier. `mod+Alt+Enter` sends, keeps that thread running in the
background, and opens a fresh new-thread composer. In a new thread, `mod+Enter`
does the same. Change these shortcuts in **Settings → General → Keybindings** under
**Composer: Opposite Queue or Steer Action**, **Composer: Start in Background**,
or **Composer: Send and Start New Thread**. These bindings take priority over the
send shortcut. Click the send button to use the configured follow-up behavior.

In an existing thread, `mod+Alt+Shift+Enter` sends and opens the next thread under
等你处理 in the sidebar, following its order and filters; with none left it stays put.
`mod+Shift+Enter` is taken by the queue shortcut below. Also in the command palette.

When a thread has queued messages, `mod+Shift+Enter` sends the first one as a steer
while a turn is running, or as a new turn when the thread is stopped. Change it under
**Queue: Send First Queued Message** in Keybindings. The first queued message's **Send now** button
shows the current shortcut as a keycap (hidden on touch screens).

Use `mod+shift+m` to choose a model and `mod+shift+h` to choose a computer.
To step a new thread to the next computer instead of opening the menu, bind
**Composer: Cycle Computer** in Keybindings. It has no default shortcut.
Use `mod+shift+e` for effort, `mod+shift+a` for permissions, `mod+shift+x` for the
directory mode, and `mod+shift+g` for the Git branch. The directory menu includes the
current checkout, a new worktree, and the previous worktree when available.
Use `mod+shift+l` to reuse the previous worktree directly.

To change effort one step without opening the picker, bind
**Composer: Increase Effort** and **Composer: Decrease Effort** in Keybindings.
Both are unbound by default. Increase wraps from the highest level to the
lowest, and decrease wraps from the lowest level to the highest.

In the model picker, press Left in an empty search field or Shift+Tab to reach
the agent list. Use Up/Down to move and Enter to choose. Right returns to
model search. Right at the end of the search moves to the highlighted model's effort
levels, and Left comes back. Choosing a model keeps the picker open on its effort. `mod+shift+up` and `mod+shift+down` switch agents directly and clear the
search. These agent shortcuts can also be changed in Settings.

These shortcuts run inside the focused web or desktop client. `mod` uses Command
on macOS and Ctrl on Windows and Linux, including GNOME, KDE Plasma, Niri, and
Hyprland. If a custom desktop shortcut takes the same keys, choose another binding
in Settings.

## Bring the window forward from any app

In the desktop app, bind **窗口：唤起到前台（全局快捷键）** in Keybindings to a key that works in every
application, not only in Fleet ADE. Pressing it brings the last window you used to the front and puts the
cursor in that window’s open session input box, including when the window is hidden in the tray, minimized, or
on another virtual desktop. That window can be the main window or a session you opened in its own window (see
below). If it is already in front with focus, the key does nothing, so it never takes focus away from a
terminal or a half-typed message. It has no default, so no global key is taken until you set one. Remove the
binding to turn it off.

The key needs a modifier such as Ctrl, Alt or Shift (function keys can go without). If another application
already holds the key, or it cannot be a global shortcut, Settings says so on that row and keeps the previous
key, or none if there was no previous key. This command is not shown in the browser.

## Open a session in its own window

With a session open, press `mod+alt+o` (**会话：在新窗口打开** in Keybindings) to open it in a window of its
own. The same entry is in the session’s menu and in the command palette. In the browser the same key opens
the session in a new tab. The new window shows only that session, without the sidebar, so you can keep two
sessions side by side. Opening a session that already has a window brings that window forward. Closing it
leaves the main window as it was.

## Copy PR references

With a PR open in the right panel or on the PRs page, use `mod+shift+c`
to copy its URL and `mod+shift+k` to copy its number with a `#` prefix.
Both shortcuts can be changed in Settings. Search for “Copy Link or Thread”
or “Copy Number”. They copy the selected PR and leave terminal input alone.
Without a PR, `mod+shift+c` copies the thread itself, which pastes into a
composer as a thread chip.

## Find in a diff

Click into a diff in the Diff panel or a PR's Code tab, then press
`mod+f` to search every file in it, including folded files and unchanged lines
hidden between changes. Enter and `Shift+Enter` move between matches, and a
match in a folded file opens it. Escape closes the search. This shortcut is not
configurable. A very large uncommitted diff loads its files as you scroll, and
find only searches the files loaded so far.

## Hardware keyboard

`Cmd+K` opens the command palette to search commands, projects, and threads.
Use the arrow keys and Return to choose a result. Escape or `Cmd+K` closes the
palette. Start a search with `>` to show only actions. `Cmd+1` through `Cmd+9`
open the first nine displayed threads, following the current list filters and
order. Those defaults run in the desktop app, so they do not take a browser's
tab shortcuts. `Cmd+Shift+H` chooses a computer.

On a keyboard that uses Ctrl rather than Command, use Ctrl in place of Cmd.

While the on-screen keyboard is open, Return inserts a new line. Command+Return,
or Ctrl+Return, still sends. A hardware keyboard follows **Settings → Threads →
Send shortcut**. Shift+Return inserts a new line.

## Edit the configuration file

Keybindings live on that computer, in
`~/.t3/userdata/keybindings.json` by default. You can edit this file directly.
It is a JSON array of rules:

```json
[
  { "key": "mod+g", "command": "terminal.toggle" },
  { "key": "mod+shift+g", "command": "terminal.new", "when": "terminalFocus" }
]
```

Fleet ADE creates the file with its defaults and adds new defaults on later startups.
New defaults do not replace commands you customized. If a new default overlaps one
of your shortcuts, [rule order](#precedence) decides which runs.
Invalid rules are ignored; if the file cannot be parsed, Fleet ADE uses defaults.

## Rule shape

Each rule requires a `key` shortcut and a `command` ID. An optional `when`
expression restricts when it runs.

Project scripts use `script.{id}.run`, such as `script.test.run`.

## Key syntax

Join modifiers and a key with `+`, such as `mod+shift+d` or `ctrl+l`.
`mod` means Command on macOS and Control elsewhere. Other modifiers are
`cmd` / `meta`, `ctrl` / `control`, `alt` / `option`, and `shift`.

## When conditions

Available context keys are `terminalFocus`, `terminalOpen`, `rightPanelOpen`,
`modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`,
`editableFocus`, `isWeb`, and `isDesktop`.
`rightPanelOpen` applies only to `rightPanel.new` and is true while the right panel is
open; the default `mod+t` uses it to open the panel's new-tab menu.
`draftThreadRoute` is true on a draft thread, including a restored draft, until it is first sent.
`editableFocus` is true while a text field, the composer, or another editor has
the keyboard. `isWeb` is true in a browser tab. `isDesktop` is true in the
desktop app. Unknown keys evaluate to `false`.

`mod+1` through `mod+9` jump to the first nine threads, and to models while the
model picker is open. The thread jumps do not run while the model picker is open.
Those defaults use `isDesktop` so they do not steal the
browser's tab-switch shortcuts. Remove that condition in Settings if you want
the same jumps in a browser.

Combine keys with `!` for not, `&&` for and, `||` for or, and parentheses:

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

## Find in the current thread

`chat.find` searches conversation messages and proposed plans in the active thread. Entering a
query searches the entire thread, including older messages. Thread search requires server support;
update an older server to enable it. Select **Retry** if a search fails. It defaults to
`mod+f` outside terminals. Press **Enter** or **Shift+Enter** to move between matches,
and **Escape** to close find.

## Precedence

The last rule whose key and condition both match wins, even if it belongs to a
different command. Put a more specific rule after a general one when they share
a shortcut.

## Commands with special behavior

`thread.stop` stops the running turn in the focused thread. It has no default
shortcut; assign one in **Settings → General → Keybindings**.

`thread.regenerateTitle` generates a new title for the focused thread, like
**Regenerate title** in the thread menu. It has no default shortcut.

`thread.undo` (`mod+z` by default) reverses the actions shown in the undo
notification, such as unpinning, marking complete, snoozing, archiving (including
batch archive), dismissing from attention, or discarding a draft. Consecutive
actions of the same kind undo together. The notice remains available for eight
seconds after the latest action. Right after an action, the shortcut works even
in a text field such as the composer. Once you type or press another key, the
field gets its own undo back. Terminals always keep their native shortcut.

`navigation.back` (`mod+[` by default) and `navigation.forward` (`mod+]`) move
through the pages you have visited, like a browser's back and forward buttons.

`chat.new` starts in the current project; when you are not in one and there is more than
one open project, it asks you to choose. `chat.newLocal` skips that chooser. Both use your
[new-thread defaults](./thread-sidebar.md#start-a-thread). `chat.newWithoutProject`
(`mod+alt+n`) starts a thread [without a project](./thread-sidebar.md#start-without-a-project).

## Reserved shortcuts

In the desktop app, `mod+w` closes the focused terminal or the active right-panel
tab. When nothing remains to close, it does nothing; it never closes the window. In a browser, `mod+w`
closes the browser tab; rebind `rightPanel.close` and `terminal.close` to an available
shortcut such as `alt+w`.

`mod+shift+t` reopens the last thing you closed on this device, newest first: a
thread you archived, or a tab such as a file, diff, or PR. Threads and tabs share one
order. A thread comes back by being unarchived, then opens. If its environment is
offline or the thread was deleted, you get a notice and nothing new is created. The list
lives on this device only, and the command palette has the same action. This shortcut
does not undo deleted work. Browsers also use it to reopen their own tabs; choose another
binding in Settings if the browser takes it first.

Many defaults include `!terminalFocus` so they do not intercept terminal input.
Keep that condition when remapping them if you want the same behavior.
`sidebar.toggle` defaults to `Cmd+B` on macOS and `Ctrl+B` on Windows and Linux.
It never takes a Ctrl chord from a focused terminal, so tmux's `Ctrl+B` prefix
reaches it. On macOS, `Cmd+B` still toggles the sidebar there. You can also toggle
it from the desktop **View** menu or the command palette.

## Desktop quit shortcut

Use `Cmd+Q` on macOS or `Ctrl+Q` on Windows and Linux. In the default **Hold** mode,
hold for 1.2 seconds or press twice within 500 milliseconds. Holding requires
keyboard repeat; if repeat is disabled, use two presses or the application menu.

Change **Settings → General → Confirmations → Quit shortcut** to **Direct** for a
single press or **Double press** for two presses only. Choosing **Quit** from the
application menu always quits immediately.
