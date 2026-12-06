# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory.

## Start a thread

On web and desktop, **New thread** starts a thread in the current project. When you are not in a
project and have more than one open project in the default or project-grouped sidebar, it opens
the project picker instead; archived projects don't count. **Shift-click** does the opposite: it
opens the picker when you are in a project, and skips the picker when you are not. You can also use
a project's own new-thread action. A new thread carries
your model and mode selections, unless the destination project has its own model default.
Its branch and directory mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.

When you change a new thread's project, Fleet ADE stays on the current computer
if that project exists there. Otherwise it selects a computer that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. It starts on your current computer; before sending, pick another computer
from the computer menu to move it there. To move a draft into a project, pick the
project in the heading.

Each thread without a project works in its own folder under `~/.t3/scratch` (the
`scratch` folder of your T3 data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

When the work grows into something real, pick **Turn into project** from the
thread's menu. The thread's folder becomes a project where it is, so nothing
moves and the agent keeps working in the same place. Other threads in that folder
move with it. Rename the project in its settings, and use **Initialize Git** to
get branch and diff controls.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the directory mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

## Move a thread to another project

Pick **Move to another project** from a thread's menu (right-click it in the sidebar, or use the
menu in the thread header), or run **Move to another project...** from the command palette while
the thread is open. The list shows the other projects on the same computer; archived projects
and projects on other computers are not offered. The thread stays open, and appears under the
new project in the sidebar.

- Moving within the same repository keeps the thread's worktree and branch.
- Moving to a project in another repository first asks you to confirm. The thread's worktree and
  branch are then unbound from it. Nothing on disk is deleted.
- Subagents, side chats and the thread's scheduled tasks move with it. Forks stay where they are.
- A thread that is working, rewinding, or running a delegated task can't move; stop it or wait
  for it to finish. Archived threads can't move either.
- Earlier rewind points still show their diffs and can rewind the conversation, but can't
  restore files after the thread has moved.
- If part of a move doesn't finish, for example a subagent that was still working, a message
  says so and offers **Retry** to finish the rest.

This needs a background service that supports it and permission to change threads on that
computer; otherwise the entry is hidden.

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.
Mark or unmark a commander from the thread menu, the command palette, or with `Ctrl+Alt+P` (`Cmd+Alt+P` on macOS).

On web and desktop, unpinning, marking a thread as done, snoozing, archiving one or
more selected threads, or dismissing a thread from attention each show a toast
notification with **Undo** for eight seconds. Archiving the thread you are currently
viewing opens the next thread in the sidebar (or the previous one when it was last, or
a new draft when no threads remain). Undo restores each thread's previous state,
including its pinned position, and reopens an archived thread you were viewing; if part
of a batch archive could not run, Undo restores only the threads that were archived.
Discarding an unsent draft from the sidebar works the same way: Undo brings back its
text and attachments. `mod+z` triggers the most recent Undo, even from the composer;
see [Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent auto-completion. Marking a thread complete removes its pin.

On web and desktop, drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Completed** header marks it complete, and dragging a completed
thread into the active list unmarks it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Mark as done**, **Unmark as done**, or **Unsnooze**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed completed section.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose. The server
saves the order, so it survives a refresh and appears on your other connected devices.

On web and desktop, the list also animates section changes made with thread actions such as
**Pin**, **Mark as done**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. Marking a thread complete clears its active
position, so using **Unmark as done** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The completed section
continues to sort by completion time.

If dragging is unavailable for one computer, update the Fleet ADE background service running on that
computer. Pinned and active reordering require server support. Threads from older background services keep
their default order until the server is updated.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected computer needs a background service update.

To change how titles are written, add **Thread title instructions** in **Settings → Threads →
Text generation**, under Advanced, such as a length limit or an identifier to put first. They apply to new and
regenerated titles. Select a project to give it its own instructions.

Agents connected through Fleet ADE can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a PR. These changes
appear across your connected web and desktop clients without requiring the originating browser to remain
open.

### Fold working threads (beta)

Threads that are working or waiting on work they will resume from move into a collapsed
**Working** section below the active list.
That includes subagents, watched PRs with checks still running, and background commands or monitors the agent
says it is waiting on. A dev server or other process an agent leaves running does not keep a thread
there. A thread returns to the top of the active list when it finishes, fails, or needs an approval or
answer. The Working section lists the thread you last sent work to first. Pinned threads stay in
the pinned section.

This is on by default. Turn it off with **Settings → General → Working section**.
Each device keeps its own choice.

While this is on, the active list is ordered by when each thread last came back to you, so you
cannot drag or move threads within it. Your saved order returns when you turn it off.

## Mark finished work as done

Choose **Mark as done** from its menu to move finished work out of the active list
without deleting the conversation. **Unmark as done** restores it to active work
and prevents auto-completion until new activity resumes the usual rules.
Manually marking an idle thread complete dismisses unanswered async questions without
sending an answer or restarting the agent. Marking a thread complete also closes its
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open unless its action has **Stop this action
when the thread completes** enabled in **Settings → Code → Actions**. You can also set
`"stopOnSettle": true` on a `t3.json` action and import it there. Start the command through
that action so T3 can stop its terminal and child processes. Commands started through an
agent's own shell tools are managed by the agent.

To reclaim disk space from completed work, turn on **Run in the thread's worktree when the
thread completes** for one of the project's actions, or set `"runOnSettle": true` on a
`t3.json` script, for example `cargo clean`. It runs each time a thread in its own
worktree completes, manually or automatically, even if a terminal there still runs a
command such as a dev server. Threads in the project's main checkout skip it. Its terminal
closes when the command succeeds and stays open when it fails.

On web and desktop, press a thread's **Mark as done** button and drag up or down to
mark every thread complete in that section between it and the one you release on.
The **Unmark as done** and **Unsnooze** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

By default, computers mark inactive threads complete after seven days and mark
threads whose PR merged. A closed PR can also mark an idle thread complete. An empty thread's inactivity counts from when it was created.
Work in progress, pending questions or approvals, and background work the agent
is waiting on prevent auto-completion. An open PR does not prevent inactivity
auto-completion unless you turn on **Keep threads with a PR** in **Settings → Threads**,
but an old closed or merged PR does not mark work complete you
resumed after it closed. Only your own messages count as resuming. A turn that
finished background work or a PR watch starts on its own does not.

To keep one thread out of the completed section no matter how long it sits idle, open its menu,
choose **Auto-complete**, and pick **Never**. The current option is checked. Pick
**Follow settings** to return to the rules in **Settings → Threads**. While those rules are off,
a thread on **Follow settings** does not auto-complete either. Manual completion, snooze, and
archive still work while it is set to **Never**.

Change these rules in **Settings → Threads**.
They continue to run when your apps are closed. On web and desktop, choose a computer at the
top to change only its rules, or **All computers** to update connected computers together.
When multiple values differ across selected computers, **Multiple values differ** is shown. Offline computers
and older background services keep their previous values. Changing a rule does not reopen
already completed threads.

## Archive idle threads

By default, a computer archives a thread that has sat idle for 14 days. Pinned threads, threads that are still snoozed, and threads with a turn in progress, a delegated task still running, or waiting for an answer or an approval stay; turn this off or change the number of days in **Settings → Threads**, and the next check uses the new value without a restart.

## Restore a deleted thread

Deleting a thread does not ask first. The thread, its side chats, attachments, scheduled tasks, and worktree are kept for 7 days, and **Undo** in the notice brings it back at once. After that, open **Settings → Threads → Recently deleted** to restore it, or to delete it permanently. Permanent deletion lists what goes with the thread and asks first. A worktree folder is not removed with the thread; the storage cleanup rules decide it. Computers on an older background service have no Recently deleted list, so deleting there is final and still asks first.

## Link a PR

The server finds the PR for each incomplete thread's saved branch, even when your
apps are closed. Completed threads keep their saved links. Update the background service if
automatic branch links do not appear.

On web and desktop, right-click a PR link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
The linked PR participates in auto-completion.

## Open a thread in its own window

Choose **在新窗口打开** in a thread’s context menu, in the command palette, or press `mod+alt+o` with the
thread open. The desktop app opens the thread in a separate window without the sidebar, so two threads can sit
side by side; the browser opens a new tab (**在新标签页打开**). Both windows use the same background service.
The tray icon and the global key bring up the last window you used. See
[keybindings](./keybindings.md#open-a-session-in-its-own-window).

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected computers by title, branch, PR, or project.
Threads you open often or recently rank higher, and for three weeks the thread
you last picked for a query ranks higher when you type that query again.
Threads whose messages contain all your words appear below, under **In
messages**, and open at the matching message. Message search needs at least
one word of three or more letters, or two for Chinese, Japanese, and Korean.
On a phone, the thread list search also lists message matches and opens them at
the matching message. A hardware keyboard opens the same palette with `Cmd/Ctrl+K`.

Use **Settings → General → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's PR
link when available, otherwise a link to the thread, which opens it from anywhere
you paste it and pastes into a composer as a thread chip (see
[sharing a thread](./prompt-links.md#share-a-thread)). To copy the thread even
when it has a PR, choose **Copy → Thread** from its context menu.
**Thread ID** copies the bare ID for scripts and the `t3` CLI. See
[keybindings](./keybindings.md) for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another agent account.
Press **Resume** in an empty composer to continue a limited or interrupted turn
manually. Do this when the provider reports no reset time, because nothing
continues the turn on its own.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. Enable **Resume after
usage limits** in **Settings → Threads** to schedule limit stops by default.
The computer must be running when the reset arrives; it resumes overdue
continuations after a restart. Stopping the thread, sending a new message,
archiving, or settling it prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Unsnooze** cancels
the snooze. Enable **Snooze until limits reset** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

Use **Agents** to follow work delegated to subagents.
A thread that delegated tasks shows how many in the sidebar. Select the count to list
them under the thread, then select one to open it.
Stop on a thread also stops the subagents it delegated to.
Before archiving the parent, wait for its delegated tasks to finish or cancel them.

Threads an agent starts in the same project are counted and listed under the
thread that started them too. They stay ordinary threads: message them directly,
and stopping the thread above leaves them running. When one waits for an approval
or an answer, the thread above shows it. Archiving the thread above moves them
back into the list.

An agent can ask to hear back from a thread it starts. When work it sent there
finishes or fails, its thread gets a notice with the result and a button that
opens the thread, and the agent picks it up. Work you send to that thread
yourself, or stop, doesn't report back.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

To choose what the thread details card shows, right-click the card or open
**Settings → Appearance → Thread details**. Hidden rows keep their keyboard
shortcuts, such as Open in editor and project scripts. **Reset to default** brings
back the standard rows.

## Side chats

A side chat lets you ask a question about a thread without adding to it. It starts
with what the thread knows, and the thread keeps working while you ask.

On web and desktop, start a message with `/side` or `/btw`, then your question.
You can also choose **Side chat** from the **+** menu in the right panel. The side
chat opens as a tab there, with its own composer. Side chats do not show in the
sidebar. Find one again under **Side chats** in thread details.

A side chat works in the same folder as the thread and starts with the permissions,
model, and reasoning level shown in the thread's composer, including for its first
reply. Change them for an individual side chat in its composer. Later changes to the
parent do not change existing side chats.

To use what you learned, choose **Bring back**. The thread gets the side chat with
your next message there. Bring back is available while the thread is idle.

Closing a side chat you never sent a message in deletes it. To delete one you used,
choose **Delete** at the top of the side chat. Deleting a thread also deletes its
side chats.

## Snooze until later

To change the choices in the snooze menu, open **Settings → Threads → Snooze options**.
Each option is a duration, such as 3 hours, or a time on a day, such as 9:00 PM
tomorrow. A weekday means the next one after today. Menus list the options soonest
first and hide a today option after its time passes. Saved with **All computers**
selected, the options apply to every connected computer.

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Unsnooze** to bring a thread back early.

A snoozed thread keeps working and stays hidden until its wake time, even while
its agent wakes itself for background work. It comes back early for an approval,
a new question, a failed run, or a message or answer you send. You can snooze an existing
question and answer when the thread wakes; the question stays unanswered.
