# Changelog

All notable changes to Prompter are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- On Windows, installing Codex CLI, Gemini CLI or Claude Code with npm now works when PowerShell blocks `npm.ps1`.

## [0.1.54]

### Changed

- The new session folder picker shows all folders from the session list, beyond the first 12. Search by name or path, use the arrow keys and Enter to choose a match, or click the x to remove a folder from the picker.

### Fixed

- Reopening a running Codex chat no longer repeats progress messages and reasoning that already appear in the saved conversation.
- A Monitor event or a finished background task that starts a reply by itself now shows in the chat. Before, the chat kept showing an older one.

## [0.1.53]

### Added

- **Other providers' agents can work without stopping to ask.** Settings, Give them full access when they edit: an agent a chat hands work to (like Codex) runs with no sandbox and no permission prompts, so it never waits on a prompt in a subchat nobody is watching. Off by default; read-only work stays read-only.

## [0.1.52]

### Changed

- **The message box fits a narrow window.** Its bottom row now follows the box's own width, so a sidebar, a side pane or the split view count as much as the window. As it narrows, the cost beside the context ring goes first (it stays in the context menu), then the hints in the empty box, then the folder's name; the model's name keeps its room longest. A very narrow box has two tidy rows, never three: folder, context and model above; the insert and dictate buttons below, with Send and Stop on the right. Send and Stop no longer slide out of the box.
- Closing the last tab of the browser pane closes the pane.
- The new tab and close tab buttons of the browser and terminal panes are bigger and easier to click.

## [0.1.51]

### Added

- Press F5 in the browser pane to reload the active tab.

### Fixed

- **An agent brings a repository that could not be synced up to date before it works.** When uncommitted edits or a conflict keep a repository behind its upstream, the agent is now told first, with the files in the way, to fix that before your request. The line above your message is short: what was not updated by name, the rest as a count.
- **A click on a browser or terminal tab, or on its close button, no longer gets lost.** The tab strip is redrawn whenever a page changes its title or loads; a click that began before a redraw and ended after it did nothing, so a tab on a busy page could take several tries to close.
- **A wake-up no longer stays in the queued messages of a chat that has nothing running.** A queued message whose turn could not start when its moment came (two wake-ups firing together, a chat busy with an agent started from a shell command, a message before it that was refused) had nothing left to send it; the queue is now looked at again every few seconds. A message sent into a waiting reply is recognised by its id when the agent takes it up, so a difference in its text cannot hold back the messages behind it. A chat whose reply you stopped still keeps its queue for you.

## [0.1.50]

### Fixed

- **A faded notice no longer takes clicks.** After a notice with an Undo button had gone, a click on the spot where it was (the Git view's Push button, for one) pressed Undo and showed "Undone: Marked inactive".

## [0.1.49]

### Added

- **A record of crashes.** When the window crashes or hangs, or Prompter ends without quitting, `crash.log` in the data folder says when and how much memory was in use.

### Changed

- **The send button greys out where Enter will not send.** In a list, with the "/" or "@" list open, or after a backslash, Enter adds a line or picks an item; the button shows it. A click still sends.
- **The insert (+) button sits beside the microphone and send buttons.**
- **More in the menu of several selected sessions.** Mark inactive, Stop replies and Copy (titles, IDs, folder paths) work on the whole selection.
- **Files open in the Code view.** "Open in editor" is gone from every menu; "Open in Code view" takes its place, and the editor command setting with it.
- **Favourite a repository from its menu or by dragging it.** Right-click it, or drag it onto Favourites; a click on its icon no longer does it.
- **Dragging no longer pushes the list down.** With no favourites yet, "Add to favourites" lies over the sidebar's top row (the filter row in the Git view) while you drag.
- **The Git view opens on the repository with the most commits to push.** A session's repositories are listed in that order too.

### Fixed

- **The Git view's Push button takes every click.** It was redrawn with each file an agent changed, and a click that landed on a redraw was lost.

## [0.1.48]

### Fixed

- **Prompter survives a memory kill.** On Linux each chat turn runs in its own systemd scope, so when memory runs out the heavy turn is ended, not Prompter and every other chat.
- **A terminal command that waits for you reports back.** A command an agent typed into a terminal tab (a sudo password, say) now tells the chat when it ended, and the tab closes.

## [0.1.47]

### Added

- **Dictate a message.** Click the microphone beside Send and choose a local Whisper model. Your draft updates as you speak, even while Prompter is minimized. Right-click the microphone to change models.

### Changed

- **Codex progress updates.** In Settings, Providers, Codex CLI, choose Descriptive for key findings and next steps or Detailed for more frequent updates. Default keeps Codex's usual behaviour.
- **An agent's row says whether it is alive, what it is doing and what it has done.** Each row above the message box has two lines: who the agent is with its counts, then its step in plain words ("Waiting on a command for 6 min 12s (a polling loop)", "Editing cart.js") and when it was last heard from, counted on every second. An icon tells working, waiting on a long command, quiet, finished, failed and stopped by a usage limit apart. An agent with no output for 3 minutes, or in one command for 10, is marked quiet, not failed. Open a row for the whole command it is in, its last note, a summary (commands, files read, edits, searches, failed calls, time inside commands, the files it changed, the commits it made) and a log where every step has its duration and how it ended (a failed command with its exit code). A click on a step shows its command in full, four or more like steps in a row fold into one line, a long pause is marked, and the log follows the newest step only while you are at its end. An agent that failed or hit a usage limit stays in the list until you open and close its row.

### Fixed

- **Codex chats signed in with ChatGPT no longer show a cache countdown or expiry warning.** Prompter leaves idle chats alone. You can still compact manually or let Codex compact when the context fills.

## [0.1.46]

### Added

- **Plan mode for Codex CLI.** The mode that was Read only is now Codex's own plan mode: Codex explores without changing anything and ends with a plan, shown as a card to approve. Approve it and the chat moves to Workspace and Codex implements the plan; turn it down with a reason and Codex plans again.
- **Codex's questions are question cards.** When Codex asks something while it works, the reply shows the question with its options, as for Claude Code. Your answer goes into the running reply.

### Fixed

- **A Codex command, edit or search shows once.** With the CLI installed, each step inside a script appeared twice, and the saved chat showed the script with raw JSON instead. Live and reopened chats now show the same rows: the command with its output and exit code, the edit with its diff, the search with its results.
- **`/review` in a Codex chat ends.** The review ran but the reply never finished. A chat that starts with `/review` is no longer listed as empty, and reopening it shows the request and the reviewer's steps.
- **"Always allow" for a Codex command stays allowed.** It is now Codex's own rule for commands that start the same way, as in its terminal, and the card says so. Before, Codex asked again for the next command.
- **Codex sub-agents read properly.** An agent's row is named after its task and ends with its answer, instead of encrypted text. A sub-agent no longer repeats the main conversation, and waiting for agents is a step of its own.
- **A link to a file in a reply opens the file.** Links such as `[notes](docs/notes.md)`, `file:///...` and the `sandbox:/...` links Codex writes for files it made did nothing when clicked. They now open the file, at its line when the link names one.
- A permission card for a Codex command or edit shows beside its own step. Web searches show what was searched. A wait shows how long it waited.
- **Codex chats open in the local Codex service can resume in Prompter.** Prompter reconnects when the chat is idle. Terminal waits now have their own labels.
- **Codex steps show what ran.** Recognized commands, edits, image reads and searches inside `exec` use the same rows as Claude. Other scripts open as readable JavaScript.
- **An agent continued with a message keeps its row.** Its row keeps its model and shows what it does, instead of "Nothing from this agent yet".
- **Plan usage can be shown again after hiding it.** Settings, Prompter, Plan usage turns the sidebar's usage bars on and off; before, the only switch was in their own right-click menu, gone once they were hidden.

## [0.1.45]

### Added

- **Agent rows say who runs them.** Each running agent above the message box shows its provider and model, and the agents of other providers it handed work to.
- **GPT-6.3 Astra** is in the Codex model list, with its price.

### Fixed

- **A waiting question or permission prompt shows when you open the chat.** Opening a chat whose reply was waiting for your answer could put the card in an earlier reply, far up the chat, with nothing to answer at the end.
- **A question card shows beside its own Asked row.** A second question in a reply no longer lands by the first one, or by an older step.
- **The sidebar no longer shows one provider's plan limits under another's name** after switching between their chats.
- **Codex models the CLI lists are no longer marked "unlisted".**

### Changed

- **A chat an agent started is left alone once it has answered.** It is no longer compacted (which spent the provider's quota), and its sidebar row shows its age instead of a warm-cache timer.

## [0.1.44]

### Added

- **Run inline commands from a reply.** A command written in the text, not in a code block, gets a small play button that runs it in the terminal pane, like a code block's Run.

### Fixed

- **A message sent into a running reply no longer stays "Sending"** when it ended in a space or a new line.
- **An agent hears back from a command it typed into its shell tab.** When the command (a sudo prompt, say) ends after the agent moved on, the chat gets the output once the shell is back at its prompt.

### Changed

- **Faster on big repositories and slow drives.** After the first look, the Git view's changes list refreshes in a fraction of a second instead of seconds (14,000 files on an NTFS drive: 4 s to 0.07 s).
- **Switching chats no longer runs git in every repository.** Counts are shared and kept for a few seconds, and git starts from a helper process so typing never pauses for it.
- **Long chats reopen at once** when nothing was added since the last look, and the part drawn first is kept to about a megabyte.
- **The Git view opens at once.** A repository's last list of changes shows while git reads the new one (seconds on a big repository or a slow drive); Commit waits for it.

## [0.1.43]

### Added

- **Pin a folder in the sidebar.** Right-click a folder and choose Pin folder: it stays on top with Active and Favourites.

### Changed

- **Active comes first.** Active is now above Favourites. Active, Favourites and the pinned folders can be dragged into any order.
- **Folders are sorted by size.** The folders that are not pinned are listed by their number of chats, the most first.
- **A compacted chat leaves Active.** Compacting a chat marks it inactive, as if done by hand, until its next reply.

## [0.1.42]

### Fixed

- **A newer install is no longer undone on quit.** On Linux and macOS, an update Prompter had downloaded and was waiting to apply when it quit went in even when a newer version had been installed in the meantime, putting the older one back. It is now dropped when the install has changed since.

## [0.1.41]

### Fixed

- **Ctrl+click and Shift+click in the sidebar start from the open chat.** Ctrl+click adds a chat to the open one; Shift+click selects every chat between them.
- **No typing lag in a new chat while repositories sync.** The git commands run before a message no longer start in bursts that held up keystrokes.
- **No more "asks permission" popups for prompts nobody has to answer.** In Bypass permissions, a call that Prompter allows by itself (often an agent inside a workflow) no longer shows a toast or system notification.
- **Copy and paste in sign-in terminals.** Ctrl+V pastes in a provider's sign-in terminal, and Ctrl+C copies when terminal text is selected.
- **Popups stay clear of the browser pane.** Notices such as "has a question for you" are centred over the chat instead of the whole window, so the open browser no longer covers them.

## [0.1.40]

### Added

- **Undo and redo in the sidebar.** Ctrl+Z takes back what you last did to a chat or group (favourite, pin, archive, mark inactive, mark read or unread, rename, delete, reorder), step by step; Ctrl+Y or Ctrl+Shift+Z does it again. A text field keeps its own Ctrl+Z once you type in it.
- **Copy an image.** Right-click an image in a message, an image you attached, or the image viewer: Copy image, Copy path, Save image as, Show in folder. The viewer also has a Copy button and takes Ctrl+C.

### Fixed

- **A page reloading in the browser pane no longer takes the keyboard** from the message box. Click the page to type in it.
- **Copy with formatting** put only plain text on the clipboard in the desktop app.
- **Switching into a long chat no longer freezes the app.** A chat now opens from its last few exchanges and loads the history above them in small pieces afterwards, instead of taking in its whole record (tens of megabytes for a long chat) at once. Going back into a chat you had open is close to instant, also while a reply is running in it.
- **A chat with a long-running reply shows its messages in order.** Opening one could put earlier parts of the running reply below the newest messages.
- **No more pauses from the repository scan.** The check for repositories in your session folders ran in one go every half minute and could stop the app for seconds on a slow or busy drive; it now runs a few milliseconds at a time.

### Changed

- **Wider messages, buttons in a rail.** Replies use the full width of the chat, with narrower margins on both sides. The view and pane buttons moved from a bar over the top right corner, where text ran under them, to a slim column down the right edge.
- **A workflow's agents, all in view.** An open workflow above the message box now grows to half the window's height before its list scrolls, and Show all opens it to its full length.
- **Notifications appear at the top.** The short messages that confirm an action ("Copied", "Archived", errors) slide in at the top centre of the window instead of the bottom, as a wider card with a border and a softer shadow; long messages wrap instead of being squeezed into half the window.

## [0.1.39]

### Fixed

- **Fetch, pull and push belong to their repository.** Switching to another repository while one pushes no longer leaves that one's button stuck on "Pushing..." or drops the result: the push goes on, its row in the list shows a spinner, and its counts update the moment it ends, also in the session's rows. Other repositories can be fetched or pushed meanwhile.

## [0.1.38]

### Added

- **Jump to your messages.** Two round buttons at the chat's lower right: up to your last message above what is on screen (again for the one before), down to the next one and then to the end of the chat. Alt+Up and Alt+Down do the same.

### Changed

- **Arrow keys move through a recalled prompt's lines first.** Up in an empty message box still shows your last prompt, now with the caret at its end: Up goes up through its lines and only from the first line to the older prompt; Down goes down through them and only from the last line to the newer one.
- **Background-task notices are tidier.** The same notice several times in a row (a monitor reporting every few minutes) is one line with a count; a monitor's line shows what it wrote; a finished command reads "Command completed" with its name, and a failed one shows its exit code. A reply that is nothing but such notices is drawn as plain lines, not as a bubble.

### Fixed

- **The message box is ready the moment a reply ends.** A turn stays open one to five seconds after its reply (the CLI may still suggest a next message, then exits), and the window looked busy for all of it. Now it does not, and a message sent in that moment goes out as an ordinary message as soon as the turn has ended, not through the queue.
- **"Stopped" shows once** after Esc or Stop, not twice.
- **No notice about the model when a chat is opened.** A chat whose last reply came from another model than it was sent with still moves the picker to that model, without a message each time you switch to it; the message stays for a reply that ends while you watch.
- **Typing no longer hangs after switching chats.** Each switch made the app check every file path the chat shows and look up the session's repositories, both while holding up the process that carries keystrokes: on a slow drive that was seconds per switch, and again whenever a running reply touched a new folder. Both now run without blocking, and the repository lookup starts one git process per repository instead of three.
- **Several chats at work no longer stall the app.** Plan-limit spend and usage statistics read each changed transcript in the background instead of in one go.
- **The window no longer freezes while a chat opens.** A session's whole record is read in a background thread. Before, opening a long chat (and the cost lookup at the end of each reply) stopped every window, running reply and terminal for as long as the read took: seconds for the largest chats.
- **Long chats stutter less while a reply is written.** Messages off the screen are no longer laid out and painted, so drawing a frame costs about a third of what it did in a chat with thousands of steps. In a chat just opened the scrollbar's size is an estimate until its messages have been scrolled through.
- **The update card's buttons match the on-device model card's.** Both cards now space their buttons the same, so the buttons are the same width.
- **Chats at work cost less in the sidebar.** The light moving over their titles redrew the window at the screen's rate; it now moves 20 times a second, and not at all while the window is hidden.

## [0.1.37]

### Fixed

- **A session's repository list holds only its own repositories.** In the Git and Code views, a session whose folder holds many checkouts listed all of them under its name, most behind "Show n more". Now the group has the repository of the session's folder and the ones it committed, edited or ran commands in; the others are in the Git view's usual groups. The Git button's tip and dot count only those too.

## [0.1.36]

### Changed

- **A message shows the moment you send it.** It appears in the chat at once and the message box is free again while the repositories sync; the sync itself starts while you type, so the turn usually begins right away. A message the app refuses goes back into the box.
- **Typing after @ no longer stutters** while the file list is being indexed.

## [0.1.35]

### Changed

- **Agent instructions are in the repository.** `AGENTS.md`, the playbook skills and hooks in `.claude/`, and Claude Code's project memory (`.claude/memory/`, linked by `npm install`) are shared by every clone; a Stop hook holds agents to committing their work.
- **Wake-ups and check-ins are one quiet line.** A wait that checks in or wakes the agent shows as a line across the chat (what it waited for, how it is going: running, done, failed, timed out, and the time) instead of an amber bubble on your side; the command and its output open below it.

## [0.1.34]

### Changed

- **Finished background tasks read better.** A task that ends after a reply is done shows as one quiet line under it ("Agent finished", its name, the time) instead of a reply bubble of its own, and the reply above keeps its footer with the model, duration and cost.
- **An agent's terminal commands report back and tidy up.** A command an agent runs in the terminal pane gets a tab of its own that closes when the command ends, and the agent gets a message with its exit code and output when it outlives the call. An agent's terminal tabs show only in its own chat, not in every chat.
- **A reply's footer shows when it came through.** The time sits at the right of the line with the model and cost (the full date and how long ago on hover), with Copy to its left.
- **Sending no longer waits long on the repository sync.** A message waits at most 5 seconds for the sync; repositories still fetching carry on and what they did is told to the agent with the next message. While it waits, the chat says so and the message box is dimmed.
- **A message is sent once.** A second Enter while the repositories sync before a turn no longer starts the same message again in a new session.

## [0.1.33]

### Changed

- **The session list makes room for the Code and Git views.** In Code, Git or several views side by side the sidebar with the sessions is hidden; Ctrl+B or the sidebar button shows it until you go back to the chat alone. Your sidebar setting for the chat is kept.
- **The Code view's project tree can be widened.** Drag its right edge when long names deep in the tree are cut off; double-click resets it.

### Added

- **Repositories sync with upstream before each message.** Before every turn, whatever the provider, the chat folder's repository and the repositories inside it are fetched and fast-forwarded, or merged when git predicts a clean merge, so an agent never starts on a stale tree. Nothing is forced: a checkout whose uncommitted edits are in the way, or that would conflict, is left as it is and the agent is told so. A line above your message says what moved. Each repository is fetched at most every three minutes. Settings > Repositories turns it off.
- **View on GitHub in the Code view.** Right-click a file, folder or tab to open it on GitHub in your browser, on the branch's upstream or the default branch.
- **A menu for the files of a commit.** In the Git view's History, right-click a file of a commit: open it in the Code view, your editor, the default program or the file manager, view it on GitHub at that commit, its change on the commit page or its history, or copy its path. Files under Changes get View on GitHub too.

### Fixed

- **Other chats' commits in a session.** A session's **Committed** lines and its Git button listed commits made by another chat, when this one ran `git log`, `git push` or similar soon after. Only commits git reports as just made by the session's own command (with the same summary) count now.
- **Send now no longer stops a reply that cannot take messages.** A reply that cannot take a message while it runs (another provider, a slash command, a lost input pipe) keeps it queued for Send now as for Send faster; it goes out when the reply ends, instead of stopping the reply and its background agents.
- **Workflow agents' spend counted.** A chat's cost and the lifetime stats now include the agents its workflow runs started; the context ring's details split the tokens between the chat, its subagents and its workflows. Chats already counted are counted again once, by difference.

## [0.1.32]

### Changed

- **Tighter model lists.** The model picker under the message box and the on-device model list have shorter rows, smaller gaps, and the permission modes sit in an even grid.

### Fixed

- **The same workflow run again shows its new run.** A wait on "the newest run" kept showing the run it first found, and a wait on a workflow or a branch showed the earlier run of the same workflow beside the new one. The chip now moves to the new run, and of each workflow only its newest run is shown.

## [0.1.31]

### Changed

- **The on-device model card is tidier.** Memory and disk sit on one line (500MB RAM, 445MB Disk), the model picker is restyled, its two buttons and those of the update card are the same size, and the card keeps closer to the sidebar's edges and the usage lines.
- **Newer on-device models.** Qwen3.5 (0.8B, 2B, 4B) and Gemma 4 (E2B, E4B) can be chosen, all Apache 2.0, with their thinking turned off so they answer as quickly as the others. Gemma 3, Llama 3.2 and Phi-4 mini, which they replace, are gone from the list; whoever had one gets the default.
- **A worktree the agent works in is shown.** When the agent edits files or runs commands in a git worktree (a separate checkout on its own branch), the folder button names it beside the session's folder, and the session's repositories list it with a **worktree** tag. Before, those changes were in no list.

### Fixed

- **The model list stays open while an agent writes.** Any scroll in the window closed an open menu, and the chat scrolls with every line an agent writes. A menu now closes only when what it was opened from scrolls.
- **Spend under a cent shows as a cost.** A provider with a few cheap replies in the last 7 days (DeepSeek, say) showed its tokens beside its balance in dollars; it now shows <$0.01.

## [0.1.30]

### Fixed

- **Workflow runs a run starts get chips too.** When the run an agent waits for (a deploy, say) starts other workflows, each of those shows beside it with its own state.
- **A question you send a message past closes.** When you sent a message while the agent's question was open, the agent stopped waiting but the card stayed, looking open: answering it went nowhere, and it came back that way when you reopened the chat. It now turns into "Question not answered" at once. The same goes for a permission prompt the agent stops waiting for.
- **No workflow chips from other chats.** A command that names no run only gets a chip when it waits for one, and only for a run made since the reply began, in the folder the command went to. A plain `gh run list` gets none, and chips no longer carry over when you switch chats.

## [0.1.29]

### Fixed

- **Your own chats no longer end up under another chat.** A chat that a command of another chat's agent merely resumed (a test copy of Prompter opening it, say) was filed as a chat that agent started and left the list. It stays where it is now, and chats filed that way come back when Prompter starts.
- **A chat moved to another model shows it.** When a model's safeguards stop a reply and the chat carries on with another model, the model button names that model (highlighted) at once, the model menu says why, and the note in the chat stays there when the chat is opened again.
- **Any model switch during a reply shows at once.** A reply that comes from another model than the one it started on puts a note in the chat and the new model on the model button, right then. The note and the model menu offer the choice for the next message: stay on the new model or go back.
- **An automatic compaction no longer claims the context was full.** Claude Code compacts at its auto-compact window, which can be well below the model's (400k for a 1M model by its default). The line now reads "Conversation compacted automatically".
- **Chats use the model's whole context window, or the size you set.** Claude Code compacted a chat on a 1M model at about 370k tokens, and Gemini CLI at half of the window. Each provider is now told to compact near the model's limit, or at the size in Settings > Compact at. Codex CLI and the built-in agent already ran to 90% and 80% of the window; a smaller size applies to them too. Your own setting in a CLI's settings file or in a chat's Advanced options still comes first.
- **A large chat says what it costs.** Above 400k tokens (Settings > Warn when a chat is over) the chat box shows the price of each step of a reply at that size and suggests compacting.

### Changed

- **The top right is three groups of buttons:** the views (Prompt, Code, Git), the form of the Prompt view (Chat, Terminal view) and the panes (terminal, browser). The right sidebar's button is gone; Ctrl+Alt+B still opens the session details.
- **Fewer buttons in the Code view.** Its own Terminal and Chat buttons are gone (the top right has them), and the file tree's header is the project, New file and a More menu (select the open file, collapse all, add another folder).

## [0.1.28]

### Removed

- **Code completion from the on-device model.** It names sessions and suggests replies; it no longer offers text at the caret in Code view.

### Changed

- **Choose the on-device model.** The card and Settings list seven models: three sizes of Qwen2.5-Coder, Gemma 3 (1B, 4B), Llama 3.2 3B and Phi-4 mini (the larger ones on Apple silicon). Each row says what it takes: memory (GPU or RAM) and disk size. Gemma and Llama come under their makers' own terms: a link is under the list, and you are asked to agree before one is downloaded. Choosing another model downloads it and deletes the one before.
- **The update and on-device model cards match the sidebar** in every theme: the same surface, border and corners as the session groups, one filled main action.
- **Prompt, Terminal view, Code and Git are one switch at the top right.** A click shows that view alone; Ctrl+click adds a view beside the others (chat, editor and Git side by side) or takes it away. The message box's Git and Terminal buttons moved there: the Git button has a dot while the session has changes or commits, and its right-click menu lists the session's repositories and commits.
- **The sidebar's top row.** An eye button, right of New session, switches the whole window between Prompts, Git and Code, whatever session is open; in Git and Code the sidebar holds the repositories or the files. Search is a button that opens a field over the row until a result is picked or it is closed. Stats and Settings moved there from the bottom. The buttons of the sidebar and of the top right are one size, evenly spaced.
- **Code and Git are views of each session.** The session list stays in the sidebar, and each session remembers its views and repository. The terminal, browser and right sidebar work in the Git view too. The session's repositories (its own, nested ones, the ones it committed in) lead the Git view's list as a group named after the session, and sit above the Code view's file tree, with branch and changed files. Switching views keeps the repository. In Git, a double click on a changed file opens it in the editor.

## [0.1.27]

### Fixed

- **A workflow run an agent waits for shows its chip, however it waits.** The run's chip (live state, jobs on hover, a click opens it on GitHub) showed only for a background command or a wake-up that named the run. It is now on the status line for any tool call about a run, and stays there for the rest of the turn while the run goes on, so a wait done as one check after another (`sleep 60; gh run view <id>`) keeps it between the checks. Recognised: `gh run watch`, `view`, `rerun`, `download` and `list`, `gh workflow view`, `gh pr checks`, `gh pr view --json statusCheckRollup`, a run's page, the REST API through `gh api`, curl or a script (a run, a job, a commit's check runs, a workflow's or branch's runs), an id kept in a variable or taken from a list, `gh.exe`, a GitHub MCP server's run and job tools, Monitor and terminal commands, and a timed wake-up whose reason has the run's link. A run found two ways shows once. For all providers.

## [0.1.26]

### Changed

- **Suggested replies: the provider's own first.** Where the provider suggests the next message itself (Claude, Codex, the built-in agent), that one is shown; the on-device model is asked only when the provider gives none (a first reply, a cold cache, Gemini, an idle chat opened later). Session names and code completion stay with the on-device model.

### Fixed

- **A message marked "Sending now" can be taken back.** A message on its way into a running reply ("Sending now", "Sending at the next step") had only Stop and send. Until the agent reads it, it now has Edit and Cancel like any queued message, and Up in an empty box takes it back to edit. For all providers.
- **Session names: fewer messages left unnamed.** A name with the word "message" in it, or with a word of the message in another form ("editing" for "edit"), was thrown away, and the session kept its first message as its name until the reply ended.

## [0.1.25]

### Changed

- **A wait for several workflow runs lists them.** A background command or wake-up that waits for a commit's runs (`gh run list -c <sha>` in a loop), a branch's or workflow's, or a pull request's checks (`gh pr checks --watch`) shows a chip for each run with its state, like a wait for one run does. The pointer on a chip lists its jobs, a click opens it on GitHub.
- **Session names at once.** With the on-device model on, a new session is named from its first message as soon as it starts (about half a second), instead of after its first reply has ended. The provider records the same name when the turn ends.
- **Suggested replies sooner and in every chat.** The on-device model's suggestion (Tab in the empty message box) shows the moment a reply is complete, without waiting for the provider's own, which replaces it when it comes. Opening an idle chat suggests one too.
- **Better names and suggestions from the on-device model.** Names are made from the message's own words: pasted blocks are left out and a long path counts as the thing it names, the examples the model learns from are the kind of message a coding agent gets, and vague words ("issue") are dropped. A name that is a list, repeats a word, answers the message or is made up is not used: the model is asked again, and when nothing usable comes the provider's own model names the session as before. Suggestions lifted from the reply or asking for what was just done are dropped.

### Fixed

- **The message box no longer flickers between one and two lines.** With a line that just fits the box's width, a scrollbar appeared for a moment, took width from the text and wrapped it, and the box went back and forth between the two heights. It now only scrolls once it is at its tallest.
- **Nothing of another session on the new session page.** What a session waits for, its agents and its queued messages show in that session only; the new session page never shows them.
- **Message box: no "ResizeObserver loop" errors.** The box's height follows a change of its width in the next frame.

## [0.1.24]

### Changed

- **Chat / Terminal is each session's own choice.** The switch moved from the sidebar footer into the message box (and the terminal's bar, for the way back). A session left in its terminal opens there again.
- **Sidebar footer.** With that switch gone, Prompting / Code / Git, Stats and Settings are larger, and the plan usage tiles have more room.

### Fixed

- **The message box grows when its text wraps differently.** Opening a pane or resizing the window or a sidebar narrows the box; a long line then wrapped onto more lines than the box showed. Its height now follows.

## [0.1.23]

### Changed

- **Sidebar footer on one line.** Prompting / Code / Git, Chat / Terminal, Stats and Settings sit in one row at every sidebar width, with plan usage above them.
- **The browser pane follows the chat.** It opens when you switch to a chat that has browser tabs and hides for a new chat or one without. A pane you closed yourself stays closed when you come back.
- **Claude Code no longer tries to credit itself in commits.** With Commit checks on, Claude Code is started with its own commit and pull request credit lines off, instead of writing one that the check then rejects. Prompter's instruction sets say the same for every provider.

### Fixed

- **A sent message still showed as queued.** When a message queued during a reply went into the turn by itself (the agent had finished its own reply and only waited for its background agents), it showed in the chat and was answered, but its Queued row with Send now and Send faster stayed above the message box until you switched chats. The row now goes as soon as the message is sent.

## [0.1.22]

### Added

- **On-device model.** A small language model that runs on your computer for the small jobs around a chat, the same for every provider, free and without sending anything anywhere. On first start a card in the sidebar offers it (**Turn on** or **Not now**); Settings, On-device model turns it on, off or deletes its files later.
  - **Session names** for Claude Code, Codex CLI, Gemini CLI and API providers alike, in well under a second and without a request on your plan. A provider's own model is asked only when the on-device model gives nothing usable.
  - **Suggested replies** (Tab in the empty message box) after a reply whose provider suggested none: always for Codex CLI and Gemini CLI, and for the others when theirs is skipped.
  - **Code completion** in Code view: grey text at the caret a moment after you stop typing, Tab to accept.
  - It is a 415 MB download (the model, Qwen2.5-Coder 0.5B, and llama.cpp to run it), checked against fixed checksums, and uses about 115 MB of memory on a Mac with Apple silicon (about 350 MB on computers where it runs on the processor). It is loaded only when something is asked of it and unloaded after a minute without a request, and it never outlives Prompter: it ends when Prompter quits, crashes or is killed. Each of the three uses can be switched off on its own.
  - A model this small is quick, not clever: its names and suggestions are plainer than a large model's.

- **Every provider gets the same window.** Prompter no longer treats Claude Code as the default case:
  - **Slash menu per provider.** The menu shows the commands of the chat's own provider and Prompter's own, instead of Claude Code's built-in list for everyone. Menu items that send a CLI command (Rewind, Show /usage) appear only where that command exists.
  - **Advanced options for every provider**: a model ID of your own and the exact command the next reply runs, as the provider builds it. Environment variables, extra CLI flags and the other options appear for the providers that take them, and are kept per provider.
  - **Rename and session names everywhere.** A provider without a rename record of its own gets its names kept by Prompter.
  - **Context ring and "X of Y tokens" for every provider** that reports the tokens in context.
  - **Cache countdown and warning from the provider's own figures** (cache lifetime and prices), not Claude Code's ratios.
  - **Settings say what they cover.** Thinking text, Subagents, Suggested reply, folder trust and session names name the providers they apply to when that is not all of yours.
  - **First start**: every agent CLI found on the computer is on, not only Claude Code. What you have turned on stays as it is.
  - Help has a documentation link per provider, the browser pane's "Ask ... about" names the chat's assistant, sign-in labels show the provider's real command, and "Copy resume command" uses each CLI's own.

- **API providers do what the agent CLIs do.** Chats with OpenAI, DeepSeek, Ollama, OpenRouter, Venice, Google AI Studio, xAI, Mistral, Groq, LM Studio and your own endpoints run on Prompter's built-in agent, which now has:
  - **Attachments and images.** Files you attach are readable, and images go to the model as images (also one a tool returns, such as a screenshot). A model that takes no images gets the reply without them, with a note.
  - **Messages into a running reply.** Send faster and Send now work, and changing the permission mode applies to the reply that is running.
  - **Question cards and todo lists**, the same cards as in Claude Code chats.
  - **Sub-agents.** The agent hands tasks to sub-agents, several at a time. Their steps show inside the Agent step and as rows above the message box, and a message typed into an agent's row goes to that agent while it runs.
  - **A plan you approve.** In Read only, the agent presents its plan as a card. Approve it and the chat moves to Edit files and the work starts; reject it and nothing changes.
  - **Web search**, done by the service itself with your key: OpenRouter, Venice, OpenAI, DeepSeek, Groq, xAI, Mistral and Google AI Studio. Read only asks before a search goes out. Ollama and LM Studio have none.
  - **More tools**: web fetch, several edits to a file in one step, Jupyter notebook cells (replace, insert, delete), and commands left running in the background (a dev server, a long build) with their output and end reported.
  - **Always allow in this folder.** An "Always allow" answer is kept for the folder, for every API provider. The rules are listed under the permission mode in the model menu, each with **Remove**.
  - **Costs and context.** Each reply's cost, the context ring and the context by category. Prices come from the service's model list (OpenRouter, Venice), from Prompter's tables for OpenAI, xAI, Google AI Studio, Groq, DeepSeek and Mistral Large (taken from each vendor's pricing page; a model that is not in a table shows no cost), or from the new **Prices** setting on a provider's card.
  - **Fast mode** for OpenAI models and Gemini 4 Carbon that have a faster tier, at that tier's price. If the service falls back to the standard tier, the reply is priced as standard.
  - **Rate limits in the usage menu** for OpenAI, Groq and Venice, read from each reply: requests and tokens used of the limit, beside balance and spend.
  - **Reasoning effort** for DeepSeek, Ollama, xAI, Mistral and Groq as well.
  - **Advanced options**: environment variables for the commands the agent runs, fallback models (used when the model is busy or gone), a spend cap per reply, a step limit, and extra request fields as JSON (temperature, provider routing and the like).
  - **Thinking text, Subagents and Suggested reply** in Settings now apply to these chats. A suggested reply is offered when the prompt cache is warm, so it costs little.
  - **Prompt caching** is asked for where a service needs asking (OpenAI, Anthropic models through OpenRouter), and cache writes are counted in the cost.
- **Codex CLI and Gemini CLI catch up with Claude Code.**
- **More of Settings and Advanced options for Codex CLI and Gemini CLI.** Both have a settings-file editor now (Codex CLI's `config.toml` as text, Gemini CLI's `settings.json`), their own flag list, environment variables and extra flags in Advanced options, an estimated context breakdown, and they follow the **Thinking text** and **Subagents** settings. Codex CLI also has plan usage with cost per percent, its captured base prompts in the Instructions picker, suggested replies, messages to a running sub-agent, Fast mode in the terminal, and **Fork from here** now cuts exactly at the message. Gemini CLI also has reasoning effort, extra instructions, and its account in Settings (sign-in only: the CLI has no sign-out). What a provider cannot do is listed with its reason in `docs/PROVIDERS.md`.
  - **Codex CLI**: sub-agent steps in the chat, images, question cards, the CLI's own model list and commands (review, skills), rename, generated session names, fork, the summary of a compaction, costs at API prices, folder trust and fast mode.
  - **Gemini CLI**: the context ring, images, its own commands and model list, todo lists, sub-agent steps, rename, generated session names, fork, costs at API prices and folder trust.
- **Compaction for Codex CLI and API providers, not only Claude Code.** `/compact` and **Compact conversation** now work in Codex CLI chats (the CLI's own compaction, through its app-server) and in chats of every API provider (the built-in agent has the model write a summary and continues from it, shown folded under a "Conversation compacted" line; `/compact keep the test names` adds what to keep in mind). The built-in agent also compacts by itself when a conversation has used 80% of the model's context, where it used to only drop old tool output. **Compact before expiry** and the keep-awake that waits for it cover these chats too: Codex CLI and the OpenAI API after about 30 minutes idle (how long OpenAI keeps a prompt cached), and any other API provider once you set **Cache lifetime** on its card in Settings, Providers. Gemini CLI can only compact in its own terminal: there the command opens the Terminal view with `/compress`, and idle chats are not compacted (the CLI compacts by itself at half the context).
- **Commit checks for agents.** Prompter now checks the commits its agents make, in any repository, for every provider. By default it blocks lines that credit an AI: co-author trailers, "generated with" lines, session links, and an AI or bot as the commit's author. Settings, Commit checks has stricter levels (AI typography such as long dashes, curly quotes and emoji in messages, then also in the code being committed) and switches for the check on push, ticket numbers, `[skip ci]`, the copyright sign and rules of your own. A repository's own hooks still run, and one that has its own AI-tell hooks keeps its own rules. Your own commits in a terminal outside Prompter are not touched.
- **Code view: an editor for the project, next to the chat.** A third mode beside Prompting and Git (the `<>` button in the sidebar footer, or Ctrl+Shift+E; Cmd on macOS). The sidebar shows the project's files, the open files are in tabs, the chat stays in a column on the right and the terminal pane sits under the editor. It opens the session's folder; any other folder or repository can be picked from the project name.
  - **The editor is Monaco, the editor of VS Code**, with an **IntelliJ IDEA keymap** by default (Shift twice for Search Everywhere, Cmd+Shift+O go to file, Cmd+E recent files, Cmd+B go to declaration, Alt+F7 find usages, Shift+F6 rename, Cmd+Alt+L reformat, Cmd+D duplicate line, Alt+Up extend selection, and so on; the Ctrl forms on Windows and Linux) or VS Code's own keys, and **JetBrains colour schemes** (JetBrains Dark, Darcula, IntelliJ Light) or colours that match Prompter's theme.
  - **Point at code in a prompt.** Select lines and press Cmd+Shift+L (or the bar that appears on a selection, or right-click): a `[code-1]` reference goes into the message, and the agent gets the file and line numbers. **Notes**: Cmd+Alt+N, or the + in the margin, writes a note on the selected lines, like a review comment; each note is its own line of the message, so you can go through a file leaving notes and send them together. The marked lines follow the text while you keep editing. Files and folders are added from the tree (right-click, or drag them into the message box) as `@path` mentions. This works the same for every provider.
  - **Files that change on disk update in place.** When an agent edits an open file, the editor shows the new text at once and keeps your caret; if you have unsaved changes in it, a bar offers Compare, Load from disk or Keep mine. Files are saved automatically after a pause in typing (or on focus change, or only by hand), and always before a message is sent.
  - **Git in the editor.** Changed, new and ignored files are coloured in the tree and tabs; lines changed since the last commit are marked in the margin (click a mark for the old text and Revert); Diff compares the file with the last commit side by side, Blame shows who last changed each line.
  - **Find in Files** (Cmd+Shift+F) searches the whole project as you type, with match case, whole words, regular expressions and file masks. It uses ripgrep when it is installed, else git.
  - **Language servers.** Completion, go to declaration, find usages, rename, problems and formatting come from the language servers on your computer, started for the kind of file you open: TypeScript and JavaScript, Python, Go, Rust, C and C++, Swift, Java, Kotlin, C#, Ruby, PHP, Lua, shell, YAML and more. Editor settings lists them, installs the ones npm has with one click, and takes your own command for any of them. Without a server, JavaScript, TypeScript, JSON, CSS and HTML still get the editor's built-in help for the open files.
  - **Editor settings** (the gear above the editor): font, size, line height, ligatures, minimap, sticky lines, whitespace, right margin, indentation, saving, and any other option of the editor as JSON.
  - **Refactoring across the project.** Rename a symbol (Shift+F6) and every use of it changes, in open files and files that aren't. Rename or drag a file or folder in the tree and the imports that point at it follow. Refactor This (Ctrl+T) lists what the language server offers, such as extract function (Cmd+Alt+M), extract constant (Cmd+Alt+V), move (F6) and organize imports. Every file changed is saved at once, so agents and Git see the result, and the notice has Undo. Needs a language server for the language.
  - **Several folders in one project.** The folder button above the tree (or right-click, Add Folder to Project) puts another folder or repository next to the project's own. Go to File, Find in Files, git's colours and live updates cover all of them.
  - **Browse with the arrow keys.** Moving through the tree shows each file as you reach it.
  - Paths in replies and tool calls have **Open in Code view** in their right-click menu, and the `[code-N]` chips of a sent message open their lines again.
  - Not in this version: a debugger, running tests from the editor, and replace across files.
- **Usage for every provider in the sidebar.** Each provider that is on has its own line in the sidebar footer:
  - **Codex CLI** shows the 5-hour and weekly limits of your ChatGPT plan, and its credits. Codex reads them without making a model call, and refreshes them after every reply.
  - **New balances** for Moonshot (Kimi), SiliconFlow and Novita, also when you add one of them as your own endpoint.
  - **Providers that report no limits or balance** (OpenAI, Google AI Studio, xAI, Mistral, Groq, local models, Gemini CLI) show what their chats used over the last 7 days: the cost at API prices where it's priced, else the tokens.
  - Each provider's figures are kept separately, so a Codex reply can't replace Claude's numbers.
  - Gemini CLI doesn't expose your plan's quota to other programs, so it shows its weekly use instead of a percent.
  - **Optional admin keys for more.** Under a provider's More settings in Settings, Providers you can add an admin or management key, stored like the API key. OpenAI then shows your organization's spend this month and its monthly limit in percent, xAI your team's prepaid balance, Mistral (Enterprise plans) your spending limits in percent, and OpenRouter your account's credits. Google's API offers no balance for any kind of key.
- **Codex CLI and Gemini CLI chats run over their richer protocols.** Codex chats now go through the CLI's app-server and Gemini chats through its Agent Client Protocol mode, instead of the one-way output of `codex exec --json` and `gemini -o stream-json`:
  - **Approvals in the chat.** When Codex or Gemini wants to run a command, change a file, use the network or call an MCP tool that its mode doesn't allow, you get the same Allow / Deny card as for Claude Code. Before, the request was refused. Codex has a new **Ask** mode (it asks before any command not known to be safe), and Gemini's Ask and Accept edits modes now ask instead of denying.
  - **Live output.** Codex shows a command's output while it runs, and its replies and reasoning as they are written. Gemini streams its thinking.
  - **Messages sent into a running turn.** Codex takes them into the turn at its next step; Gemini takes them as the next prompt in the same turn. Changing the permission mode while Gemini runs applies at once.
  - **More detail.** Codex shows each file change as a diff with line numbers and updates the plan as it goes. Token usage is reported per turn, and Codex also reports the model's context window. Gemini edits show their diff.
  - **MCP servers for Gemini without a settings file.** Prompter's tools go to the Gemini session directly.
  - These need Codex CLI 0.59 or newer and Gemini CLI 0.33 or newer. Older versions run the old way. The new code was written from the CLIs' published sources and tested against stand-ins for them; reports from Codex and Gemini users are welcome.
- **Shell commands show their output while they run.** A command an agent runs used to show only the command itself until it ended. Now what it prints shows under the command as it goes, and the step's own line shows its latest output line. A folded group of steps names the step it is on ("Run the tests -> ok 3 - parses config") instead of only "Ran x3". A command in the background keeps showing its output after the agent moves on. This works in Claude chats (Prompter follows the output file the CLI writes for each running command) and in chats with API providers (Prompter's own agent runs the commands, so it streams their output directly). Codex chats show it too (see below). The Gemini CLI doesn't report a command's output before it ends, so its steps still show it only at the end.
- **The computer stays awake until warm chats are compacted.** With keep-awake on, Prompter now also keeps the machine up after replies end, while a chat's prompt cache is still warm and auto-compact has yet to compact it, so the compaction is not missed and the next message does not resend the whole conversation at full price. It is a sub-setting of Keep awake (Settings), on by default.
- **Waits check in every minute.** An agent waiting on a command (a build, a deploy, a CI run) is no longer left to sit out the whole timeout: while the command runs, the agent gets a check-in every minute with how long it has run and its latest output, and has to deal with a wait that is stuck, waiting for the wrong thing or already failed. The wait row shows the interval; agents can space check-ins out (up to 30 minutes) for waits known to be long and quiet.
- **Prompter waits for a workflow run the agent forgot to wait for.** When a reply starts a GitHub Actions run (`gh workflow run`, `gh run rerun`) and ends without setting a wait for it, Prompter sets one itself: the chat shows which workflow and run it is waiting on, and the agent is woken with the result when the run ends. Nothing is added when something already waits for that run, when the run has already finished, or while the agent still has background work going.

### Changed

- **Shorter settings text.** Descriptions and hints in Settings are cut to the essentials.
- **Shorter session names.** Generated names are now 2 to 4 words (about 28 characters) and leave out the project's name, so they fit the sidebar. Applies to Claude Code and to API and local models; sessions already named keep their names.
- **Agents commit finished work.** Prompter's instructions now tell agents to commit a fix or feature locally as soon as it is done and checked, instead of only when asked. Pushing, branches, pull requests and git configuration still wait for you to ask.

### Fixed

- A new chat is no longer listed twice in the sidebar for up to two minutes when you opened another chat right after sending its first message.
- **Warm chats are still compacted after Prompter restarts.** Compact before expiry only knew the chats that had a reply since Prompter started. Quitting or updating Prompter within a chat's warm hour forgot the chat: it was never compacted, and the computer was not kept awake for it. The chats still to compact are now saved and picked up again on the next start, including a reply that was still running through the restart.
- **Keep awake no longer holds the computer up for a chat that can't be compacted.** A chat whose cache ran out while it was open in the Terminal view (or had a message queued) stayed on the list of chats to compact, so the computer never went to sleep. Chats of a provider that Prompter can't compact (Gemini CLI) are no longer held for the first seconds after a reply either.
- **OpenRouter balance.** OpenRouter's account credits now need a management key, so with an ordinary key the balance stayed empty. Prompter now falls back to what is left of the key's own spending limit, when it has one.
- **macOS updates no longer leave the previous copy registered as a second Prompter.** The old version moved aside during an update stayed registered with macOS under the updater folder, so the Dock and Open With could find two Prompters; it is now unregistered when the new version is put in place.
- **Clicking a covered button in the Prompter window fails instead of hitting what covers it.** An agent's `app_click` on a button under an open dialog used to click the dialog and report success; it now says what is in the way.

## [0.1.21]

### Fixed

- **No keychain password prompts when opening Settings on macOS.** Listing the API providers asked whether keys could be stored in the keychain, and on macOS that question itself read "Prompter Safe Storage", which after every update meant entering the login password twice. The keychain is now only used when an API key is actually saved or read.
- **Update downloads recover from a stalled or dropped connection.** A download that gets no data for 30 seconds, or loses its connection, is tried again (3 tries in all) instead of hanging for minutes and then failing with "Cannot call write after a stream was destroyed".

## [0.1.20]

### Added

- **What's new shows every change since your version.** The update's **What's new** opens the new changelog page on the website with every release between the version you had and the one you are getting, each with its date, instead of only the newest release's notes. The page also works on its own: https://roe69.github.io/prompter/changelog/

### Changed

- **Updates show in the sidebar**, above the plan usage, instead of over the chat. One card of the same size at every step: the version, a bar that fills while it downloads and moves while it checks and prepares, then Restart, What's new and Later.
- **macOS updates are prepared in Prompter's own folder**, not in Applications, so macOS no longer registers the copy waiting to be installed (or its helper apps) as another app.

### Fixed

- **No sign of an update on its way.** An update downloading in the background showed nothing until it was ready, so a slow download looked like nothing happening.

## [0.1.19]

### Added

- **Tab to use a suggested reply (Claude Code).** After a reply, the CLI's prompt suggestions (`--prompt-suggestions`) guess the message you would most likely type next ("run the tests", "commit this"). It shows in the empty message box; **Tab** puts it in the box to edit or send. It costs one small extra request per reply, read from the prompt cache, and the CLI skips it on a cold cache, early in a chat and when it has nothing obvious to suggest. To keep the CLI able to send it, a turn keeps its input open up to 4 seconds after the reply, or until a message is queued. Settings > **Suggested reply** turns it off.
- **Browse for a new chat's folder.** The folder menu of a new chat has a **Browse...** button next to the path box: it opens the system's folder dialog (starting at the folder chosen last), so a project no longer has to be typed in by its full path.
- **Backslash and Enter makes a new line**, as in Claude Code: typing `\` and then Enter replaces the backslash with a line break instead of sending.

### Fixed

- **"session busy (running or open in terminal)" when sending.** A message sent while the chat's previous turn was still finishing (the window had lost its stream, or the CLI had not exited yet after its reply) was refused. It is now queued for that turn and goes out when it ends. A chat open in the Terminal view says so, and messages queued meanwhile go out when that terminal closes.
- **Lifetime stats on macOS and Windows missed most of your history.** Claude Code deletes old transcripts but keeps its own daily count (`~/.claude/stats-cache.json`); Prompter only read that count for other user folders (a Windows drive seen from Linux), never your own. Now it is read on every platform, so the days whose transcripts are gone show up again, marked as estimates. Turning off "other folders" no longer hides it.

## [0.1.18]

### Added

- **Keep awake while Prompter works** (Settings, on by default). While a reply runs or a wake-up waits for a build, the computer does not go to sleep, so the agent is not frozen mid-reply and the run it watches is not missed. The display can still sleep, and it does not count as activity: Discord and other apps still show you as away.
- `app_state` (the built-in tool for checking the app) now says where the updater stands: the latest version, whether one is staged and waiting for a restart, and the last check. It also says whether keep-awake is holding the machine up.

## [0.1.17]

### Fixed

- **macOS: "Prompter.app.update-..." appeared as another app in System Settings.** The updater staged each new version as `Prompter.app.update-<number>` in Applications, and macOS registers every app it finds there, so Screen Recording and similar lists showed extra Prompters, and a permission given to one never reached the app you run. Staged and kept-aside copies now have names macOS does not take for apps, and the swap refreshes macOS's app registry.

## [0.1.16]

### Fixed

- **macOS: a Prompter icon appeared in the Dock for every chat turn.** Each turn starts a bridge to Prompter's built-in tools, and it was the Prompter app itself started with `--mcp`; macOS creates every process started from the app bundle as a regular app, so it showed in the Dock until it hid itself 30 ms later. On macOS the bridge is now `prompter-mcp`, a small command-line program inside the app (`native/mcp-relay.c`) that is never an app: no Dock icon, and it starts in a millisecond instead of loading Electron. It does what the Electron bridge did, including waiting for Prompter while it restarts.

## [0.1.15]

### Fixed

- **A chat on Bypass still asked before commands.** A turn that a wake-up or a queued message started ran in the permission mode saved when it was queued, and the messages you sent into that turn kept it. Prompter now remembers each chat's current mode and starts its own turns in it; a turn the window attaches to takes the chat's mode; and a mode change during a turn reaches Claude Code itself (it is started able to switch to Bypass later), so it stops asking instead of each prompt being answered for it.
- **Questions from the agent were sent on the first click.** A click now only picks an option; **Send answer** sends it (a double click picks and sends).
- **Answered questions could not be read again.** The answered card now keeps each question's full text with your answer under it.

### Changed

- **The old app after a macOS update is kept for a day**, since chat turns that carried on through the restart run their bridges from it; it was deleted after a minute.
- **macOS updates install automatically** when automatic installs are on: the new version is downloaded, verified and staged next to the installed app, and swapped in the next time Prompter quits or restarts.

## [0.1.14]

### Fixed

- **macOS asked for your login password every time Prompter opened.** The updater asked the keychain whether secure storage was available each time it reported its state, and the app is only ad-hoc signed, so macOS could not remember an "Always Allow" across versions. It no longer touches the keychain unless a saved GitHub token is actually read.
- **Clicking Prompter did nothing while it ran in the background.** A window the tray icon had hidden did not come back from the Dock icon, and opening Prompter again (Finder, Spotlight) after its window was closed did nothing at all. Both now show the window, making a new one if needed.
- **Two Prompter icons in the Dock, and the pinned one did not open the running app.** 0.1.12 marked the app as a background element that turned itself into a regular app at start; the Dock did not match that process to a pinned Prompter. The app is a regular app again. The per-turn `--mcp` bridges hide themselves before macOS registers them, so they still never show in the Dock.

### Changed

- **A waiting chat shows its wait in the sidebar.** A chat whose agent set a wake-up shows a clock in its time column: how long until a timer is due, or how long a command has been waited on (the reason and when it gives up are in the tooltip), in place of its prompt-cache countdown.

## [0.1.13]

### Changed

- **macOS updates are seamless.** The new version is copied next to the installed one while Prompter keeps running (about a second); quitting or **Restart Now** swaps the two bundles in milliseconds and the restart opens the new version. Before, a helper mounted, verified and copied the update only after Prompter had quit, and for that time opening Prompter did nothing. Chat turns that are running carry on through the restart: the old bundle their bridges run from is kept until they end.

- **New chats remember what you pick for them.** A model, permission mode (Bypass too), effort or fast mode chosen on the new-chat screen, in the menu or with a slash command, is what the next new chats start with. A model picked there becomes the one marked "default". Choices made inside an existing chat still stay with that chat.

### Fixed

- **After an update, chats stayed "running in the background".** A turn whose reply had ended before the update, but whose CLI never exited (macOS 27), was picked up again as running. The new Prompter now ends such a turn.
- **A sent message took up to 5 s to show in the sidebar.** The list only refreshed on its 5 s poll, and a new chat appeared only once its transcript existed. Now the chat moves to the top as working the moment you send, and a new chat gets its row at once, titled with your first line, until the real one replaces it.
- **"Still running in the background" with nothing running.** After a reply, a chat said it was still running in the background, with no task named, whenever the agent CLI had not exited yet. The line now appears only while the CLI reports background tasks or a background call has not reported back.
- **A wait on a GitHub job showed no run.** A wake-up or background command that polls `gh api repos/<owner>/<repo>/actions/jobs/<id>` (or `.../runs/<id>`, or `gh run view --job <id>`) now gets the run's badge with its state and name, like `gh run watch` already did; for a job, its run is looked up.
- **Wake-ups showed in the wrong chat.** The "Waiting: ..." line above the message box stayed when you opened another chat (until it had loaded) or started a new one. It now only shows in the chat whose agent set the wake-up.

## [0.1.12]

### Added

- **Allow all this turn.** A permission card has a button that allows this tool call and every other one the agent asks about until the reply ends, so Ask mode no longer stops you at each command. Questions from the agent still wait for you, and the next reply asks again.
- **Slash commands without sending a message.** `/model`, `/effort`, `/fast`, `/mode`, `/context`, `/cost`, `/usage`, `/stats`, `/config`, `/rename`, `/clear`, `/new` and `/help` now act in Prompter at once, also while a reply runs: nothing is sent to the agent and nothing is queued or interrupted. Commands that need the CLI's own screen open in a terminal while the reply carries on.

### Changed

- **Auto is the default permission mode** for Claude Code models that support it, when your settings leave the mode at Ask. Models without Auto, and a mode you pick, work as before.

### Fixed

- **macOS 27: chats stayed "running in the background" after every reply**, so a new message only went out after Stop. Prompter ends a turn by closing the agent CLI's input, a named pipe, and on macOS 27 programs like Claude Code never see a named pipe close. A CLI that is still there a few seconds after its turn has nothing left to do (reply ended, no message waiting to go in, no background task) is now ended by Prompter, and the turn counts as ended normally.
- **macOS: a Dock icon for every reply.** Each chat turn starts Prompter's MCP bridge (`Prompter --mcp`), and macOS could give each one its own Prompter icon in the Dock. The app bundle is now marked as having no Dock icon, and only the app window's process shows one.

## [0.1.11]

### Added

- **Workflows you can follow.** A workflow the agent starts (a script that runs many agents in phases) now has a row above the message box like a background agent: its phase, how many agents run and are done, tool uses and tokens. Open it for every phase and agent, with what each is doing. Its step in the reply shows the workflow's name, what it is for and the same progress, in place of the bare word "Workflow" over the script as raw text.

### Fixed

- **Background agents and workflows stopped after ten minutes.** When a background task finished and the agent, replying to its result, started more background work (a second workflow, another agent), that work was stopped ten minutes after the reply ended, and no message could be sent into the turn any more. Prompter closed the turn's input too early, and Claude Code ends background work once nobody can reach it. The input now stays open across the agent's follow-up replies, and a chat's background work is never cut off by that time limit.

- **New chats ignored the default model.** A new chat started on whatever model was last picked on the new-chat screen, not on the model marked "default". New chats now always start on the default; a pick before the first message counts for that chat only. "Make default" in a model's options sets your own default for new chats.
- **Stats: days without tokens.** The oldest days in Claude Code's own count have only a message count, so the per-day chart showed them as 0 tokens and a hairline bar. They now get their share of the tokens Claude Code's all-time totals hold beyond the later days, by their message counts, marked as estimates.

### Changed

- **Hitting a model's limit.** "You've hit your Fable limit" now comes with buttons that continue the chat at once on another model (your default first, then the newest of each family the limit does not cover), and one that opens the model menu.
- **Stats per day are easier to read.** Each day's whole column takes the pointer, not just its bar, so a quiet day is as easy to point at as a busy one; months are labelled under the chart; and dates read "Wed 3 Jun 2026" in place of "2026-06-03" or the system's short date.
- **Wake-ups give up sooner.** An agent waiting for a command is now told to set the time after which it gives up close to how long the wait should really take, so a wait for something that takes minutes no longer says it gives up hours later.
- A reply whose turn still runs no longer has a rule with a lone Copy button under it; the button still appears when you point at the reply.

## [0.1.10]

### Added

- **The workflow run a chat waits for.** When the agent waits for a GitHub Actions run (a background `gh run watch`, or a wake-up on one), the waiting line shows the run with its state. Click it to open the run on GitHub; hold the pointer on it for its jobs, the step each is at and how long they took.

### Fixed

- A chat that was compacted (by itself before its cache expires, or with `/compact`) is no longer marked as having a new message.

## [0.1.9]

### Added

- While an agent waits in a `sleep`, the status line counts down how long is left.

### Changed

- **Messaging the session while its background agents work.** A queued message goes out when the session's own agent has ended its reply, no longer only when every background agent and command has ended too; typed while the agent only waits for them, it goes at once. The agents and commands carry on, and their rows above the message box stay.
- **Send now no longer stops the reply by itself.** **Send now** (Ctrl+X) still interrupts: the agent leaves off what it is writing and reads the message, after a tool call in progress. **Send faster** (Ctrl+X, then F) has the agent read it as soon as it can, at its next step, with nothing interrupted. Before, a Send now that the agent had not taken up after six seconds (a long tool call, or a slow start of the answer) stopped the reply and with it every background agent. A message on its way now has **Stop and send** for that, which says what it ends.
- The `@` file list answers as you type, with no delay, also in a folder that holds many repositories: each repository in it is listed by its own git, so build output and other ignored files no longer fill the list, and a big workspace is searched in a few milliseconds a letter. Checked-in `node_modules` and compiled leftovers are left out, a deleted or renamed file is never offered, and dependency and build folders show in a folder's listing once their name is typed.
- Up in an empty message box takes the newest queued message back to edit, like the Edit button on its row, instead of showing it and leaving it queued.

## [0.1.8]

### Fixed

- Typing in a queued message that Up put in the message box now takes it out of the queue, so the edit changes that message instead of leaving the old one queued beside a new one.
- A message removed from the queue with the X on its row is no longer lost: Up finds it again in that chat, and with an empty message box Down brings it straight back.
- Prompter no longer keeps the processor busy for as long as a chat is at work: the moving light on a working chat's title and the spinners redrew the whole window at the screen's refresh rate (up to 240 times a second on a fast monitor), and they now move about 20 times a second. A long reply is also drawn at most 20 times a second while it is written.

## [0.1.7]

### Added

- An agent that a shell command started in a chat can be stopped from that chat: the Stop button (or Esc) interrupts its process.
- **Agents started from a shell are picked up.** When an agent runs another agent's CLI in a command (`claude -p "..."`, `codex exec ...`, `gemini -p ...`) instead of using the built-in `agent_run` tool, Prompter now finds that process, shows its session under the chat that started it, marks it as working until the process ends, and keeps its transcript updating while you have it open. This also works for one put in the background (Linux), and does not depend on the built-in tools being on. Linux and macOS.
- **Lifetime usage.** Prompter keeps a running count of everything the chats on this computer have used: spend at API prices, tokens (input, cached, output), replies, turns and the time agents worked, per day, per model and per provider, and how many percent of each plan limit were used over all its windows. The **Stats** button next to Settings (bottom of the sidebar) shows it. Codex CLI and Gemini CLI chats are counted too, by their tokens and replies (no prices are known for them), and the page lists what each provider's figures are counted from. Every day is kept and shown (a chart of all days and a table), each reply dated by its own day. Chats in other user folders on the same computer (a Windows profile seen from Linux) are counted too, and days whose chats Claude Code has already deleted come from its own daily count, as marked estimates. A bar in the page and a dot on the button show when a count is running. The count is kept as counters in one small file (`stats.json`), not as a log; chats from before are counted in the background, and a deleted chat keeps its figures.
- **Cost for API providers.** Sessions of Venice, OpenRouter and DeepSeek show what they cost, like Claude Code sessions do: the conversation's total with a breakdown per model, and the cost of each reply. Venice and OpenRouter state their prices in their model lists; DeepSeek's come from its pricing page, at half price outside its peak hours. Each reply's cost is kept with the reply, so a later price change does not rewrite it; replies from before are counted at today's prices. The model menu shows these prices per model. A provider whose prices are not known shows token counts only.
- **Idle sessions are compacted before their cache expires.** A random 2 to 5 minutes before a session's prompt cache runs out, Prompter compacts it, so taking it up later re-sends a summary instead of the whole conversation at the full price. Claude Code sessions that had a turn since Prompter started, with a one-hour cache and at least 40k tokens of context; once per reply, never while a reply runs or a message is queued. The agent then continues from the summary. On by default; **Settings, Compact before expiry** turns it off.
- **Send faster, and a Send now that stops nothing.** A message typed while a reply runs still waits in the queue until the whole reply has ended, background work included. Two ways send it sooner, into the running reply (Claude Code): **Send faster** (Ctrl+X, then F) has the agent take it up at its next step, after the tool call or message in progress, the way the CLI itself picks up a message typed meanwhile; **Send now** (Ctrl+X) has the agent take it up at once, leaving off what it is writing. Neither stops a running tool or a background agent, and when the agent is only waiting for its background agents both are taken up immediately. Until the agent takes the message up it shows as on its way. Before, Send now stopped the reply and everything it had running. A reply that cannot take messages while it runs (another provider, or one started before Prompter was restarted) keeps a Send faster message queued, and Send now stops it to send, as before.
- **Running agents above the message box.** While a session's subagents run, each has a row above the message box: what it was asked, what it is doing right now, its tool uses, tokens and how long it has run. A click opens the row: what the agent wrote and did so far, carried on live, with **Show in reply** for its full step (tool results and diffs) and a field to send it a message. A message to an agent queues like a message to the session, which passes it on to the agent: it waits in the agent's row with **Send now**, take back and remove, and goes out when the current turn ends. With Send faster or Send now it reaches the agent while it works. In the chat such a message shows as "To agent" with what you wrote. The status line under the reply, which before showed only the last thing any one of them did, keeps to the session's own agent and is hidden while that agent only runs or waits for the agents in the rows. Its time reads in minutes and hours once it passes a minute.
- **Split view**: two chats side by side. Drag a chat from the sidebar onto the right half of the chat, or right-click it and choose **Open to the side**. Each half has its own thread, message box, model and running reply; drag the divider to resize. The pair becomes a group in the sidebar, below Active, named **Side by side** until you rename it, and you can have several: click a row to show that pair, any other chat to show it alone. Drop a chat on a row (or on a half of the pair on screen) to put it in that half, drop one row on the other or use the group's swap button to swap sides, drag a row out to anywhere else in the list to take that chat out of the group, and use the group's close button to ungroup. Groups come back after a restart.
- **Venice.** Settings > Providers has Venice (venice.ai) among the API providers: paste a Venice API key, or set `VENICE_API_KEY`, and its models are listed from the service.
- **Subchats.** A session an agent starts with another provider ("ask Venice", "have DeepSeek review this") is a subchat of the chat that asked: its step in the reply shows the brief beside what the other agent wrote and did, live while it works, with **Open subchat**; in the sidebar it sits under that chat instead of among your own chats.
- **Venice rules** instruction set: the rules Venice adds for its own models, to use with any provider.
- **Usage for every provider.** The usage lines at the bottom of the sidebar cover every provider that is on, not only the open chat's: Claude Code's plan windows, and what is left on the account for Venice, DeepSeek and OpenRouter. The last known figures are kept, so they are there right after Prompter starts.

### Changed

- The browser pane's tabs belong to the chat they were opened in: switching chats switches the tabs, and each chat's stay loaded for when you come back. An agent's browser tools see and open only its own chat's tabs, and can read and screenshot them while another chat is in view.
- Up in the message box walks through the queued messages first, then the prompt history, and Down walks back. A queued message you look at this way stays queued (its row is marked, and Enter does not queue it twice); the Edit button on its row is what takes it out of the queue.
- **A quieter sidebar.** A chat at work no longer has a spinner in front of its title: a light moves back and forth over the title itself, so more of it fits. The chats an agent started stay folded under their chat until you click the count on its row, their rows no longer carry a provider tag (it is in the tooltip), and the count, queue and time take less room. Folded parts point right and unfolded ones down everywhere, the sidebar's groups included.
- **Sidebar rows have no buttons to hit by accident.** The star, pin and mark-inactive buttons that appeared over a chat's row under the pointer are gone: a click on a row opens the chat. Those actions are in the row's menu (right-click, or the "more" button that takes the place of the time), with their shortcuts as before.
- **Subchats fold under their chat.** A chat whose agent started other agents' chats shows their count on its row; a click on it folds or shows them. They are open while there are three or fewer, or while one runs, is unread or is on screen. Each subchat's row names its provider, and its tooltip the model.
- **Usage at the bottom of the sidebar.** Limits that reset together share one block: the figures and the time left until the reset (counting down, to the minute) stand above one bar with two strips, the whole plan's on top and the per-model part's below it. The weekly figure goes by the provider's name (`Claude 93%  Fable 92%  2d 4h 12m`). The balances of API providers share one line.
- **Shorter context menus.** A chat's menu is grouped (open, where it sits in the list, the chat itself, its folder and copies, delete), with the folder actions and the copies in submenus. Message and code block menus keep one **Copy** and put the other formats and the message ID under **Copy as**.
- **One model list for every provider.** The model menu lists the models of all providers that are on, each under its provider's name, and the search covers them all; picking a model picks its provider. The Provider dropdown is gone. In a chat, which keeps the provider it started with, picking another provider's model offers a new session in the same folder.
- **A model ID is typed once.** For API and local providers, a model a session got a reply from is in the model list from then on, also when the service does not list it itself. Before, a model entered under **Other model ID** was gone from the menu as soon as another model was picked.
- **API and local models ask instead of being refused.** When the built-in agent (Venice, DeepSeek, OpenAI, Ollama, ...) wants to do something its permission mode does not allow (run a command or edit a file in Read only, write outside the session folder or into `.git` in Edit files, use a window tool outside Full access), the reply shows the same permission card Claude Code's prompts use: **Allow once**, **Always allow in this session** or **Deny** with a reason. Before, the call was refused and the agent could only tell you what to run or to switch the mode. Needs Built-in tools on; an agent another agent started is still refused.
- **Instructions belong to the model, and start with nothing added.** New sessions run under the provider's own prompt (Claude Code's, Codex CLI's, Gemini CLI's) instead of the Prompter set, which replaced it; API and local models, which have no prompt of their own, keep the Prompter set. Picking other instructions for a new session sets them for the model selected: later new sessions with that model start with them. The choice made before for all new sessions is dropped. In the model menu, Instructions is folded to the choice in force, and the button under the message box names the instructions only when they are not the plain ones. Agents started with `agent_run` run under their provider's own prompt too.
- **API and local providers run commands in Edit files.** The built-in agent (Venice, DeepSeek, OpenAI, Ollama, ...) had no shell in **Edit files**, its default mode, so a session that needed one command (`npm test`, `git push`) had to ask you to paste it into a terminal or be switched to Full access. It now runs shell commands there, started in the session folder, and may use the terminal pane tools and `wake_when_done`, as Claude Code does in Accept edits. Its file tools still write only inside the session folder and outside `.git`. That limit is on the file tools, not on the shell: a command runs as you and can reach whatever you can. **Read only** still runs nothing, and **Full access** still means writing anywhere (and driving Prompter's window), with its confirmation. An agent another agent started with `agent_run` gets no shell.
- **Providers are set up before they are turned on.** A provider's card in Settings > Providers shows what it needs while it is still off: whether its CLI or local server is installed, with the **Install** button, or the API key field, and a **Turn on** button. An API provider's card is its key field and **Save key**, which also turns the provider on; base URL, default model and the rest are under **More settings**. The "unconfirmed" labels and warnings on every provider but Claude Code are gone, and so are the provider tags on chats in the sidebar.

### Fixed

- The line that says what a reply is waiting for no longer keeps naming background commands that have already ended, with a time that went on counting from the first of them. A command that ended is taken off the line when the CLI reports its end.
- A chat where an agent started from a shell command is at work no longer gets a false "Background task stopped" note: the context-usage check left such chats alone only once they were noticed again after a restart, and resumed their session before that. Those agents are now remembered across restarts.
- A reply that was still running when Prompter restarted can take messages again: its input is a named pipe that outlives the app, so a message for that chat goes into the reply instead of having to stop it, background agents and all (not on Windows).
- What you typed on the new-session screen is no longer lost when Prompter restarts (or its window reloads): opening the last chat at startup wiped that draft. It is there again when you click **+**, at the top or in a folder.
- **Bypass permissions no longer asks.** A call the CLI's own safety checks held back used to come up as a card that allowed itself after 30 seconds; it is now allowed at once, and the chat only notes that it was. Switching to Bypass permissions while a reply runs applies to that reply too, a waiting prompt included, instead of only from the next message.
- The cache warning of a session that was compacted while idle no longer counts the conversation as it was before: it gives the size it was compacted to, which is what the next reply sends.
- Prompter no longer freezes for seconds shortly after it starts. To say how much of a plan limit
  a chat used, it read every transcript of the past week in one go as soon as the window asked
  for the plan figures (measured: 3.3 seconds for 930 MB, during which no click was answered).
  What it reads is now kept in `plan-index.json`, so a start only reads the transcripts that
  changed, and it gives way to other work between files.
- Each start writes how long its steps took, and where the app stalled, to `startup.json` in the
  data folder.
- The step of an agent of another provider (`agent_run`) shows what that agent is doing while it
  works. Its activity side stayed at "Nothing was recorded for this agent" whenever the step had
  been drawn while the window caught up with a turn already under way (after switching to
  another chat and back, a reload, a restart), which is most of the time for a long task. It is
  now filled for every step that has no answer yet, follows the agent's latest step, and the
  step's own line says how many steps the agent took and what it does right now, also when folded.
- Agents of other providers (`agent_run`):
  - A delegated agent can ask for permission. It ran without any way to ask, so whatever its mode
    did not cover (a shell command such as `ssh` in a Claude Code delegate) was simply denied, and
    the agent that had started it could only work around that. It now gets the permission prompt
    (and no other built-in tool): the request shows in its chat, under the chat that started it,
    whose count in the sidebar is highlighted while an answer is waited for.
  - Several `agent_run` calls made in one reply run at the same time (up to 3). They ran one
    after another: the built-in agent waited for each, and the server queued the calls of one
    session.
  - A call without `provider` is no longer answered with "provider must be a provider id from
    agents_list", which read as if the id were wrong. The provider is taken from the model when
    only one provider has it; otherwise the error says that it is missing and lists the ids.
- A turn that is still running when Prompter is restarted (or updated) keeps its built-in tools:
  permission prompts, `agent_run`, wake-ups, the browser and terminal panes. The turn itself
  always carried on, but its access to the tools ended with the app, so every tool call after the
  restart failed and a permission prompt was denied. The access of chat turns is now kept across
  the restart (as a hash of its token, in `run/mcp-grants.json`), and the bridge waits up to 30
  seconds for the app to come back before it fails a call.
- **Send now** on a queued message, while the agent is in the middle of a long step (a build, a
  wait), no longer sits there until that step is over: when the agent has not taken the message
  up after six seconds, the reply is stopped and the message goes out as the next turn.
- A message that was on its way into a reply ("Sending now", "Sending at the next step") is no
  longer lost when the reply ends or is stopped before the agent took it up: it goes back to the
  front of the queue.
- The cache warning no longer claims that a chat with a warm cache will be read again in full
  ("New instructions mean re-reading the whole conversation") when no other instructions were
  picked for it: a chat started with its model's default instructions was taken for one whose
  instructions had changed.
- Chats of API and local providers (Venice, DeepSeek, ...) no longer drop out of **Active** after
  five minutes. Those providers do not report how long their prompt cache lasts, so five minutes
  was a guess, shown as a countdown that read like the chat's age. Their chats now stay in Active
  for an hour after the last request (a message of yours counts, also when no reply followed) and
  show their age; the cache countdown is left to providers that report it.
- Hovering a chat in the sidebar no longer puts its "more" button on top of the count of chats it
  started, the wake-up clock or the queue count: the time it replaces keeps its place.
- The message box remembers where the caret (or the selection) was in each chat's draft, and how
  far it was scrolled, instead of starting over when you come back to the chat.
- A compacted conversation no longer looks like a new one started in the middle of the chat. The summary the CLI hands the agent was shown as a long message of yours; it is now folded under the "Conversation compacted" line, which also says whether the context was full and how many tokens went in and came out.
- `/compact`, `/context`, `/usage` and every other slash command the CLI can run without its terminal UI now run in the chat, with the output as the reply, instead of switching to the Terminal view. **Compact conversation** in the context menus does the same, and `/clear` starts a new session in the same folder. Only commands that are a terminal screen in the CLI itself (`/login`, `/rewind`, `/permissions`, ...) still open the Terminal view.
- Opening a session again while its reply runs no longer starts the status line over: the timer counts from when the reply (or the part of it after a wait for background work) really started, the line says what the agent is doing instead of going back to "Thinking", the waiting time is kept, and the status word stays the same for the whole reply.

## [0.1.6]

### Fixed

- A conversation was shown as "no longer cached" (and left the sidebar's Active group) five minutes after a reply whose last message had only read the prompt cache and written nothing new to it, although the session's cache lasts an hour and the next reply still used it. The lifetime now comes from the newest reply that wrote to the cache.
- A session whose transcript ends in more than 256 KB of the CLI's own records after the last reply no longer loses its cache status or counts as idle since an early reply.

## [0.1.5]

### Added

- **Shell commands that change files show a diff.** Most edits an agent makes go through a shell command (`sed`, a script), and those showed only the command and its output. Claude Code reports which files such a command changed, and the step now lists them as a diff under its output, with the added and removed line counts in its header.
- **Subagents show their work in full.** Each tool call inside an Agent step is a step of its own with what it returned, and an edit shows its diff, where there was one line naming the tool. Saved sessions show the same, read from the subagent's own transcript; before, a past agent kept only its result.
- Codex CLI: an `apply_patch` step shows the patch as a diff per file (new, changed, moved and deleted files) in saved sessions. A live turn still only names the files, as Codex's stream has no patch text.
- A hook that failed shows as a line in the reply with what it printed, a request the CLI is retrying shows in the status line, and a compaction shows as a divider while the turn runs, not only when the session is opened again.
- An Agent step's header shows the model it ran on, its tool uses, tokens and time. A step notes when its command was interrupted, runs in the background, or when you changed an edit before accepting it.
- Web search and code execution that the API runs itself show as steps with their results.

### Changed

- **Edits stay visible in the reply.** A step that changes a file (an edit, a written file, a patch) is no longer folded into a collapsed "N steps" group with the tool calls around it: it stands in the reply on its own with its diff open, like in the terminal.
- Diffs of Claude Code's edits use the patch the CLI reports: they have the file's line numbers and the lines around the change, and a file that was written over shows only what changed, where every line counted as added before.

## [0.1.4]

### Changed

- When a reply ends but its agent keeps running because it is waiting for background work (a command it started in the background, a background agent), the status line under the reply now stays and says what it is waiting for and for how long, where before only the sidebar spinner showed that anything was going on. It goes back to the normal status when the task reports in.
- Prompter's instruction sets now tell the agent to be economical: read only the part of a file it needs, keep command output short, run the narrow check while iterating, write densely without repeating what you can already see, do the work itself when it is a handful of steps, and ask before starting more than two or three sub-agents, a multi-agent workflow or anything else that multiplies the cost. The Autonomous, Code review, Minimal and General assistant sets carry the same limits.
- The instructions viewer shows the one prompt you opened, named in its header, without the row of other prompts next to the title.
- Git view: after a fetch, pull or push the toolbar button, the ahead and behind counts and the "not pushed" marks in History change at once, before the "Pushed" notice shows. Before, the button kept saying "Pushing..." until the next status had run, and History went blank while it reloaded.
- The Prompting / Git switch in the sidebar footer is the same two icon buttons in the same corner in both views. From a session, its Git button opens that session's repository (as Ctrl+Shift+G does), and its Prompting button goes back to the session.
- Git view: the repository list has an **Active** group on top, like the session list: repositories with a session whose agent is running or whose prompt cache is still warm, with a spinner while an agent runs and the number of active sessions.
- In the Bypass permissions mode, a permission prompt the CLI still raises (its own safety checks) no longer blocks the turn until you answer: the card counts down and the call runs by itself after 30 seconds. Deny stops it; "Wait for me", or typing a reason, keeps it waiting for you. Questions from the agent always wait.

### Fixed

- The Prompting / Git switch no longer shows cut-off labels in the Git view.

## [0.1.3]

### Added

- **Wake-ups: agents can wait for things.** A session's agent can now ask to be woken later instead of sleeping in a command or leaving the waiting to you: after a delay (`wake_after`), or when a command it starts in the background ends (`wake_when_done`), for example `gh run watch <id> --exit-status` for a GitHub Actions run. It sets the wake-up, ends its turn, and the session gets a message with the result when it fires, like a message you queued. What a session is waiting for shows above the message box (the reason, when it wakes or how long the command has run, and a button to cancel), the sidebar marks the session with a clock, and the wake-up itself shows in the chat as "Woke up: (reason)". Wake-ups survive restarting Prompter. Part of the built-in tools, for every provider that has them; Prompter's instruction sets tell agents to use it instead of polling.
- **Run on more commands.** The Run button on a command in a reply (it types the command into a terminal in the session folder and sends the output to the agent when it finishes) now also shows on blocks the agent did not mark as shell: an unmarked or "text" block whose lines read as commands (a known program, a script path such as `sh /path/go.sh` or `./build.sh`, a `$` prompt), or a short one the text before it tells you to run. Prompter's instruction sets tell agents to give such commands in their own shell block.
- **Instruction sets for every provider.** Prompter now comes with its own instruction sets, and the Instructions picker offers them for Claude Code, Codex CLI, Gemini CLI and API or local models alike. **Prompter** is the default for new sessions of every provider: a provider-neutral set of working rules in the spirit of Claude Code's (read before changing, stay in scope, verify, ask before anything hard to undo, report plainly). Eight more build on it or stand alone: Autonomous, Collaborative, Plan first, Code review, Debugging, Explain as you go, Minimal (for small local models) and General assistant. The eye icon shows a set in full. Claude Code's own prompt, the captured prompts and Custom are still there; Codex CLI and Gemini CLI get the picker for the first time. Agents that a session hands work to run under the Prompter set as well. If you had never changed the choice for new sessions, it moves from the CLI's default to the Prompter set once.
- **Install tools from Settings.** A provider whose CLI is missing has an **Install** button on its card in Settings, Providers: Claude Code, Codex CLI and Gemini CLI, and the local servers Ollama and LM Studio. The card shows the exact command before you click: the vendor's own installer where there is one, otherwise Homebrew, winget or npm, with a menu when this computer has more than one way. It runs in the Terminal view, where you watch it and answer its prompts; nothing runs with administrator rights unasked. When an agent CLI is in, Prompter offers to sign in next. The "not installed" bar above a new session and the Git view's GitHub CLI bar have the same button, and Settings lists **Other tools** (Git, GitHub CLI, Node.js) with their versions and an Install button for any that are missing. On Linux, npm installs go to `~/.local` when npm's own folder needs root.
- **Session names.** A new session gets a short name from its model after the first reply, in place of your first message in the sidebar. Claude Code sessions are named by the CLI's own title model and the name is saved the way the CLI saves it, so `claude --resume` shows it too; sessions of API and local providers are named by the session's model. Each costs one small extra request per session; turn it off in Settings (Session names) to keep your first message. A name you give with Rename always wins, and names that Claude Code, the Claude desktop app or Gemini CLI already saved are shown as before.
- **Questions in chat.** When Claude Code asks you something (its `AskUserQuestion` tool), the reply shows the question with its options to click and a field for an answer of your own, instead of a permission card with the raw request. One single-choice question is answered by the click; several questions come one at a time with Previous and Next, and Send on the last one. An option's preview shows beside the options while it is picked or pointed at. Skip tells the model to carry on without an answer. The answered question stays in the reply as one line per question.
- **Permission prompts in chat.** When Claude Code wants to run a tool its permission mode does not allow by itself (a shell command in Ask or Accept edits, a web fetch), the reply shows a card with the command, diff or URL and **Allow once**, **Always allow in this folder** and **Deny**, with an optional reason for the model. Always allow adds the rule shown on the card (for example `Bash(curl:*)`) to the folder's `.claude/settings.local.json`, as the CLI's own "don't ask again" does. The turn waits for your answer; a session that is not in view gets a toast, a dot in the sidebar and, when the window is not focused, a system notification. Stopping the turn or quitting Prompter denies what is still waiting. Works in every permission mode, through the built-in tools (Settings, Built-in tools on).

### Fixed

- Run on a command with several lines, sent to a terminal that had only just opened: the lines after the first were read by whatever the first one ran, so a `sudo` password prompt took the next command as the password, failed, and showed what you typed next on screen, which then went to the agent with the output. Run now waits for a new shell to be ready, sends a command a line at a time to a shell that does not take a paste as one piece, and leaves what you type while it runs out of what the agent gets.
- Run on a command in a reply failed with "sendText is not a function"; it now types the command into the terminal pane as intended.
- Agents started with `agent_run` worked in your home folder instead of the session's folder, and `agents_list` did not mark the caller's own provider.
- Claude Code chat turns in the Ask and Accept edits modes denied every tool call that needed approval ("requires approval ... this session can't take interactive input"), so only Bypass could run shell commands. They ask in the chat now.

## [0.1.2]

### Changed

- Git view: a commit that is not pushed yet has an accent-coloured marker in History instead of a small grey arrow, and the numbers in the push and pull badges line up with their arrows.
- README: badges for what Prompter is built with.

### Fixed

- Git view: History showed an old list after a commit, checkout, pull or push made while the window was hidden or the Prompting view was open. The toolbar counted the new commit but History did not list it until the repository was reopened. History now reloads whenever the branch tip, the branch or the distance to the remote changes, and after a fetch.

## [0.1.1]

### Added

- **Session commits.** When a session commits, the reply shows a "Committed" line with the commit's summary and a **View diff** link that opens it in the Git view's History, also for commits in repositories nested inside the session folder. The message box has a **Git** button that opens the session's repository in the Git view and lists the commits the session made; the Git view's toolbar has **Back to session**. Ctrl+Shift+G from a session goes to that session's repository.
- **Providers.** Settings has a Providers section instead of a Claude Code one: turn on Codex CLI (ChatGPT plans, through OpenAI's own CLI), Gemini CLI, and API or local models (OpenAI, DeepSeek, Ollama, OpenRouter, Google AI Studio, xAI, Mistral, Groq, LM Studio, or any OpenAI-compatible endpoint you add) next to Claude Code. Each card shows whether the provider is installed or reachable and signed in, and holds its settings; Claude Code's defaults and `settings.json` editor moved into its card. Pick a provider per new session in the model menu; sessions of all providers share the sidebar. Only Claude Code is confirmed working: the others are marked unconfirmed and need testing.
- **Built-in agent** for API and local providers: reads, searches and edits files and (in Full access mode) runs shell commands, with Read only / Edit files / Full access modes, streaming, thinking text, custom instructions and Prompter's built-in tools.
- **Agents of other providers**: sessions can hand a task to an agent of another provider (`agents_list` and `agent_run` in the built-in MCP server), for example a Codex review of a Claude change. Can be turned off in Settings.

### Changed

- Sidebar: chats in Active and chats pinned in a folder can be dragged (or moved with Alt+Up/Down) into your own order, like favourites. Active chats have a "Mark inactive" button in place of the pin, which sends the chat back to its folder until its next reply. Active chats also keep their place while they stay active (new ones are added on top) instead of re-sorting on every reply. The pin and favourite buttons swapped places, so the star sits next to the menu button.
- `@` file references find files and folders inside repositories nested in the session folder (a workspace of separate clones), at any depth, by name or by path. A typed folder narrows the search to anything below it (`plugins/osrs/acc` finds `plugins/osrs/_api/.../accountmanager`).
- `@` file references list main code before test and resources folders (and what is in them), unless the search asks for those. Those rows carry a `test` or `resources` tag and a quieter name.
- `@` file references: a typed path (`../repo/name`, `~/code/repo/name`, an absolute path) searches inside the repository on that path instead of only listing one folder at a time; `../name` searches the folder above the session folder.
- Prompter is one self-contained Electron app: no local HTTP server and no browser "web mode". The UI loads from the app's own `app://prompter/` protocol with a strict CSP (`connect-src 'none'`) and reaches the back end over IPC (`window.prompter.api` / `window.prompter.stream`), handled in the main process by the same route code through an in-process dispatcher. Nothing listens on TCP; the per-launch token cookie, Host / Origin checks and the saved port are gone. `npm run web`, `bin/web.js` and the Python terminal fallback are removed.
- The built-in MCP server moved from HTTP to a local per-user socket (a 0600 Unix domain socket, or a named pipe on Windows) that the agent CLI reaches through a stdio bridge, `prompter --mcp`, authenticated with a per-run token as before.
- Browser storage (model picker, sidebar state and other UI choices) is copied once from the old `http://127.0.0.1:<port>` origin, so it survives the move.
- Git view: the commit identity (name and email) sits above the commit summary instead of behind a toolbar button. Its popover shows the GitHub account `gh` uses with its profile picture, lets you switch or add accounts, and saves the name and email for this repository or all repositories (Save only lights up when something changed).
- Git view toolbar: smaller buttons, and Fetch / Pull / Push is one split button.
- Dropdown buttons close their menu when clicked again, everywhere in the app.
- Sidebar footer: the Prompting / Git switch always comes first, and the plan usage bars are hidden in the Git view.
- RoeLite theme: higher contrast, with neutral near-black surfaces instead of brown ones and clearly stepped layers.
- Releases: only the newest pre-release is kept (publishing one deletes the others and their tags), and only the 3 newest releases keep their downloads.

### Added

- Git view updates live: while it is open and the window is visible, the open repository is watched, so edits, commits, staging, branch switches and fetches (including an agent's or a terminal's) show up within a fraction of a second. Polling stays as a fallback.
- Git view favourites: click a repository's icon in the list or the toolbar. Favourites get a gold icon and are listed first as `owner/repo`; the filter matches `owner/repo` too. The repository menu has a Switch to section with favourites and recently opened repositories.
- Git view: a repository with its own commit identity offers Use global to go back to the global one.
- GitHub profile pictures in the Git view's account list and commit box, fetched by the app and cached for a day (see the FAQ).
- `app_*` MCP tools for Prompter's own window: `app_state`, `app_screenshot`, `app_dom`, `app_click`, `app_type`, `app_key`, `app_navigate`, `app_reload` and `app_logs`. They are on by default, behind the existing Built-in tools setting.
- `prompter --mcp`: register Prompter's MCP server with any MCP client (Claude Code: `claude mcp add prompter -- prompter --mcp`). It replaces web mode as the way agents and CI smoke tests look at and fix the UI. See docs/MCP.md.

- Public-repo docs: a rewritten README with downloads and FAQ, CONTRIBUTING (build, tests, layout, providers, releases), SECURITY.md, issue and pull request templates, the MIT license and a demo screenshot.
- Git hooks (`.githooks`, enabled by `npm install`): commits and added lines must be plain ASCII with no AI credit lines; `npm run check && npm test` run before a push that touches code.
- Themes: a Theme setting with RoeLite (warm black and gold, default), Claude (the original Claude Deck palette, dark and light), Midnight, Paper, High contrast, Nord and Solarized, and a Mode setting (System / Dark / Light) for themes with both variants. Every colour now comes from one token block per theme in `src/web/themes.css` (syntax highlighting, the terminal's 16 ANSI colours, diffs, context-usage categories and the window background included); open terminals recolour live and the desktop window and title bar follow the theme. The app icon is the original Claude Deck logo again. The old Appearance setting carries over as the Mode. See docs/THEMES.md.
- Self-updater for the desktop app, which updates from GitHub Releases. It checks on launch and every hour, and from Settings or the app menu. A banner offers Update / Release notes / Later, and nothing installs without a click. Channels: Automatic (pre-releases until the first stable release), Stable or Pre-release. Private repository access comes from a token saved in Settings (encrypted with safeStorage) or the GitHub CLI login; anonymous access works once the repository is public. Every download is checked against `sha256sums.txt`, and on Windows against the Authenticode signer. Windows updates through Squirrel's `Update.exe`, AppImages replace themselves atomically, `.deb`/`.rpm` installs go through `pkexec`, and on macOS a helper swaps the app bundle from the DMG. See docs/UPDATES.md.
- Releases also carry Squirrel's `RELEASES` and full `.nupkg` per Windows arch (`squirrel-<arch>-*`), and builds record their release repository in `package.json` (`prompterUpdateRepo`).
- Built-in MCP server: every chat turn and Terminal view gets Prompter's own tools as the MCP server `prompter` (browser pane: open, navigate, back / forward / reload, read, screenshot, tabs; terminal pane: open, run, read; notify), injected with `--mcp-config` next to the user's own MCP servers. Per-process tokens, input validation, folder limits and a screenshot rate limit; a Settings switch turns it off. Providers opt in with the `mcp` capability. See docs/MCP.md.
- New look: warm black-and-gold theme (orange for actions, gold for highlights) with a light theme and an Appearance setting (System / Dark / Light). Warm syntax colours for code and the terminal; new gold-and-orange icon.
- Plan usage in the sidebar comes from `GET /api/plan`, including model-scoped windows such as "Weekly - Fable", with a dot on the limit that applies right now.
- The cold-cache warning states how many tokens the next reply re-sends and what share of your plan limit it uses, e.g. "re-sends 187.51k tokens: ~0.034% of your weekly limit ($0.750) instead of <0.001% ($0.019)". The share is calibrated from your own replies since the window started; API-billed accounts see dollars.
- Settings: what the cache warning shows (% with $, % only, $ only, off) and the token count above which Send asks twice (0 = never).

### Fixed

- A reply with nothing to show (only blank text, or thinking the CLI sent without its text) no longer leaves an empty bubble in the thread.
- Readability: the Undo button in toasts was gold on a gold toast in most themes and is now the toast's own text colour. Secondary text, error text, links and diff colours were too faint in Claude, Nord and Solarized (and slightly in Paper) and are stronger; Solarized's accent buttons and Nord's and Solarized Dark's danger buttons use dark text.
- Git view speed: switching back to a repository is instant, hovering one in the list starts loading it, and lists with thousands of changed files stay fast. Its git reads no longer take git's lock, so they never collide with an agent's git commands.
- Git view: loading shows spinners, and no panel stays stuck on "Loading".
- The message box keeps its controls on one row: the folder and instruction labels shorten instead of pushing Send onto a second line.
- Sidebar category headers highlight on hover like the rows under them.
- Plan usage no longer mixes the CLI's two scales (a 0..1 fraction per turn, integer percent from `get_usage`); both are stored as 0..100.
- Plan calibration counts a reply copied into a forked transcript once, and model-scoped windows match their family from display names like "Opus 4.5" as well as "Fable".
- Light theme: orange text (warnings, tags, checks) uses a darker shade for readable contrast; dark-theme placeholders use RoeLite's #c8c8c8.

## [0.1.0]

First release of Prompter, a desktop front end for coding-agent CLIs. It grew out of an earlier single-folder prototype.

### Added

- Desktop app (Electron) for Windows, macOS and Linux, with the server running in the main process, a locked-down sandboxed window, an app menu and remembered window state. `npm run smoke` self-test.
- Headless web mode (`npm run web`) for development (removed since; see Unreleased).
- Provider interface (`src/server/providers/`) so other agent CLIs can be added; Claude Code is the first provider.
- Claude Code provider: chat turns over `stream-json` with live streaming, session list and transcripts from the CLI's own files, rename, archive, pin and trash, captured system prompts and instruction sets, model picker from the account catalog with optional access checks, context usage, plan usage bars, API-equivalent cost estimates, advanced CLI flags, permission modes, effort and fast mode, folder trust, `settings.json` editor with backups, sign in / out through the CLI's own commands.
- Terminal view running the interactive CLI in a pseudo-terminal (node-pty; Python bridge fallback in web mode on macOS/Linux).
- Terminal pane with tabs of the user's own shell in the session's folder.
- Browser pane (desktop) with tabs, URL bar and navigation, in a separate sandboxed profile; local dev-server links open there.
- Windows support for `claude.exe` and the npm `claude.cmd` shim; login-shell `PATH` import on macOS/Linux.
- Security: loopback-only server, Host / Origin / Sec-Fetch-Site checks, per-launch token exchanged for an HttpOnly cookie, CSP, no CDN code (libraries served from `node_modules`).
- Hardening from the final security audit: Electron fuses in packaged builds (no RunAsNode / NODE_OPTIONS / inspect, asar only), no prototype-polluting settings keys, atomic settings/config writes, double cmd.exe escaping for npm shims, flag-like model/agent values and loader env vars (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, ...) refused.
- Data dir outside the app bundle (OS app-data folder, `~/.prompter` in web mode, or `PROMPTER_DATA_DIR`).
- Installers built in GitHub Actions with the RoeLite installer-src pipeline: Windows Squirrel setup (x64, arm64) EV-signed through Cloud KMS, macOS DMG (x64, arm64, unsigned), Linux AppImage, deb and rpm (x64, arm64), a packaged-app smoke test and checksums on releases.
- Routes answer HTTP 501 when the active provider lacks an optional member; child processes don't inherit an AppImage's own `PATH` / `LD_LIBRARY_PATH` entries.
- Docs: README, CONTRIBUTING (with a provider skeleton), architecture and provider references, issue and PR templates.

[Unreleased]: https://github.com/roe69/prompter/compare/v0.1.54...HEAD
[0.1.54]: https://github.com/roe69/prompter/compare/v0.1.53...v0.1.54
[0.1.53]: https://github.com/roe69/prompter/compare/v0.1.52...v0.1.53
[0.1.52]: https://github.com/roe69/prompter/compare/v0.1.51...v0.1.52
[0.1.51]: https://github.com/roe69/prompter/compare/v0.1.50...v0.1.51
[0.1.50]: https://github.com/roe69/prompter/compare/v0.1.49...v0.1.50
[0.1.49]: https://github.com/roe69/prompter/compare/v0.1.48...v0.1.49
[0.1.48]: https://github.com/roe69/prompter/compare/v0.1.47...v0.1.48
[0.1.47]: https://github.com/roe69/prompter/compare/v0.1.46...v0.1.47
[0.1.46]: https://github.com/roe69/prompter/compare/v0.1.45...v0.1.46
[0.1.45]: https://github.com/roe69/prompter/compare/v0.1.44...v0.1.45
[0.1.44]: https://github.com/roe69/prompter/compare/v0.1.43...v0.1.44
[0.1.43]: https://github.com/roe69/prompter/compare/v0.1.42...v0.1.43
[0.1.42]: https://github.com/roe69/prompter/compare/v0.1.41...v0.1.42
[0.1.41]: https://github.com/roe69/prompter/compare/v0.1.40...v0.1.41
[0.1.40]: https://github.com/roe69/prompter/compare/v0.1.39...v0.1.40
[0.1.39]: https://github.com/roe69/prompter/compare/v0.1.38...v0.1.39
[0.1.38]: https://github.com/roe69/prompter/compare/v0.1.37...v0.1.38
[0.1.37]: https://github.com/roe69/prompter/compare/v0.1.36...v0.1.37
[0.1.36]: https://github.com/roe69/prompter/compare/v0.1.35...v0.1.36
[0.1.35]: https://github.com/roe69/prompter/compare/v0.1.34...v0.1.35
[0.1.34]: https://github.com/roe69/prompter/compare/v0.1.33...v0.1.34
[0.1.33]: https://github.com/roe69/prompter/compare/v0.1.32...v0.1.33
[0.1.32]: https://github.com/roe69/prompter/compare/v0.1.31...v0.1.32
[0.1.31]: https://github.com/roe69/prompter/compare/v0.1.30...v0.1.31
[0.1.30]: https://github.com/roe69/prompter/compare/v0.1.29...v0.1.30
[0.1.29]: https://github.com/roe69/prompter/compare/v0.1.28...v0.1.29
[0.1.28]: https://github.com/roe69/prompter/compare/v0.1.27...v0.1.28
[0.1.27]: https://github.com/roe69/prompter/compare/v0.1.26...v0.1.27
[0.1.26]: https://github.com/roe69/prompter/compare/v0.1.25...v0.1.26
[0.1.25]: https://github.com/roe69/prompter/compare/v0.1.24...v0.1.25
[0.1.24]: https://github.com/roe69/prompter/compare/v0.1.23...v0.1.24
[0.1.23]: https://github.com/roe69/prompter/compare/v0.1.22...v0.1.23
[0.1.22]: https://github.com/roe69/prompter/compare/v0.1.21...v0.1.22
[0.1.21]: https://github.com/roe69/prompter/compare/v0.1.20...v0.1.21
[0.1.20]: https://github.com/roe69/prompter/compare/v0.1.19...v0.1.20
[0.1.19]: https://github.com/roe69/prompter/compare/v0.1.18...v0.1.19
[0.1.18]: https://github.com/roe69/prompter/compare/v0.1.17...v0.1.18
[0.1.17]: https://github.com/roe69/prompter/compare/v0.1.16...v0.1.17
[0.1.16]: https://github.com/roe69/prompter/compare/v0.1.15...v0.1.16
[0.1.15]: https://github.com/roe69/prompter/compare/v0.1.14...v0.1.15
[0.1.14]: https://github.com/roe69/prompter/compare/v0.1.13...v0.1.14
[0.1.13]: https://github.com/roe69/prompter/compare/v0.1.12...v0.1.13
[0.1.12]: https://github.com/roe69/prompter/compare/v0.1.11...v0.1.12
[0.1.11]: https://github.com/roe69/prompter/compare/v0.1.10...v0.1.11
[0.1.10]: https://github.com/roe69/prompter/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/roe69/prompter/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/roe69/prompter/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/roe69/prompter/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/roe69/prompter/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/roe69/prompter/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/roe69/prompter/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/roe69/prompter/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/roe69/prompter/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/roe69/prompter/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/roe69/prompter/releases/tag/v0.1.0
