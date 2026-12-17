# Prompter guide

Everything about installing and using Prompter. The short version is in the [README](../README.md).

## Installing

- **Windows:** double-click `PrompterInstaller.exe`. It installs Prompter for
  your user (no admin rights needed), adds a Start menu entry and starts it.
  The installer and the app are code-signed. If SmartScreen still shows "Windows
  protected your PC", click **More info**, check that the publisher is shown,
  then **Run anyway**.
- **Mac:** open the .dmg and drag Prompter to Applications. The app is not
  signed with an Apple Developer ID and not notarized, so the first time,
  **right-click Prompter and choose Open**, then Open again. (Or allow it under
  System Settings, Privacy & Security.)
- **Linux, AppImage:** right-click the file, open Properties and tick "Allow
  executing as program" (or run `chmod +x PrompterInstaller.AppImage`), then
  double-click it. The AppImage needs FUSE; without it, use the `.tar.gz`.
- **Linux, .deb or .rpm:** open it with your software installer, or run
  `sudo apt install ./PrompterInstaller.deb` or
  `sudo dnf install ./PrompterInstaller.rpm`. Prompter then shows up in your
  app menu.
- **Linux, home-folder install (no root):** unpack the `.tar.gz` into a folder
  you own and start `prompter` from there:

  ```sh
  mkdir -p ~/.local/opt/Prompter
  tar -xzf PrompterInstaller.tar.gz -C ~/.local/opt/Prompter
  ~/.local/opt/Prompter/prompter
  ```

  A copy in a folder you own updates itself in place.

Prompter finds the `claude` CLI on its own, including the native installer and
the npm version. If it does not, set `CLAUDE_BIN` to the CLI's full path. If
the CLI is not installed yet, Prompter says so above the message box and has
an **Install** button there (see [Installing tools](#installing-tools)).

## Features

- **Instruction sets**: choose the system prompt each session runs with, or
  write your own. See [Instructions](#instructions).
- **Git view** (Ctrl+Shift+G): a GitHub Desktop-style home for your
  repositories, in the same window. See [Git view](#git-view).
- **Code view** (Ctrl+Shift+E): an editor for the project next to the chat,
  with references and notes that go into your prompt. See [Code view](#code-view).
- **Chat view** with live streaming, tool calls with diffs, todo lists and
  highlighted code. Codex CLI's commands, edits, tool calls and web searches
  show in the same rows as Claude Code's, with live output, exit code and
  diff, whether Codex ran them directly or from one of its scripts. A script
  that only computes something shows as JavaScript with its output; a wait
  shows how long it lasted. Sessions use the CLI's own settings, `CLAUDE.md`, plugins,
  hooks and login.
- If the local Codex service already has a chat open, Prompter tries to
  reconnect through the CLI's proxy. When another client is still working
  on a reply, wait for it to finish before retrying. A reconnected chat
  uses the service's existing tools and startup configuration.
- **Terminal view**: the interactive CLI in a real terminal, so every slash
  command (`/login`, `/model`, `/config`, ...) works. Switch with Ctrl+`.
- **Slash commands in the chat** that Prompter can do itself run at once,
  also while a reply runs, and send nothing to the agent: `/model [name]`,
  `/effort [level]`, `/fast [on|off]`, `/mode [ask|auto|plan|edits|bypass]`,
  `/context`, `/cost`, `/usage`, `/stats`, `/config`, `/rename [title]`,
  `/clear` or `/new`, `/help` (tagged "app" in the list). Commands that need
  the CLI's own screen open in a terminal, also while a reply runs, except
  the ones that change the conversation (`/compact`, `/rewind`, ...).
- **Cost per conversation**: what each conversation and each reply would cost
  at API prices, priced with the CLI's own price data and broken down by model.
- **Usage for every provider**: the sidebar footer has a line per provider
  that is on. Plan limits show in percent: the 5-hour and weekly limits of
  your Claude plan (and on subscription plans the share of your limit each
  conversation used), and those of your ChatGPT plan for Codex CLI, plus its
  credits. API services show their balance where the service tells (DeepSeek,
  OpenRouter, Venice, Moonshot, SiliconFlow, Novita). Providers with neither
  (OpenAI, Google, xAI, Mistral, Groq, local models, Gemini CLI) show what
  their chats used over the last 7 days: the cost at API prices where it is
  priced (under a cent shows as <$0.01), else the tokens. Click the footer for
  the details.
  Some services show more with an admin key, which you can add under the
  provider's **More settings** in Settings, Providers. It's optional and
  stored like the API key (encrypted with your system keychain when there is
  one). OpenAI: your organization's spend this month and its monthly limit in
  percent. xAI: your team's prepaid balance. Mistral (Enterprise plans): your
  spending limits in percent. OpenRouter: your account's credits. Google's API
  has no balance for any kind of key.
- **Lifetime usage**: spend at API prices, tokens, replies, turns and working
  time since you started using Prompter, per day, model and provider, and the
  plan percent used over all windows. Open it with the Stats button next to
  Settings, at the top of the sidebar. Kept as counters in `stats.json` in the data folder.
- **Sessions sidebar**: every session of the providers you have on (each
  CLI's own session files, and the built-in agent's), grouped by folder (pinned folders first, then the ones with the most chats), with pinned and archived groups, search, drag to reorder,
  rename, export and delete (to a trash folder you can restore from).
- **Split view**: two chats side by side. Drag a chat from the sidebar onto
  the right half of the chat (or right-click it, **Open to the side**). Each
  half has its own message box, model and running reply; the terminal,
  browser and Git views stay the window's. Drag the divider to resize.
  The pair is a group in the sidebar, below Active (rows L and R), named
  **Side by side** until you rename it with the pencil on its header. You
  can have several such groups; one is on screen at a time. Click a row to
  show its pair, any other chat to show that chat alone. Drop a chat on a
  row, or on a half, to replace the chat there, and drag a row out to
  anywhere else in the list to take that chat out of its group; the
  header's buttons swap the sides or ungroup the two chats.
- **Model picker**: the models your account offers, favourites, and effort,
  fast mode and the 1M context window where the provider and model have them.
  **Advanced options** holds what the provider's replies take besides: for a
  CLI its other flags and environment variables, with a preview of the
  command; for API and local models environment variables for the commands
  the agent runs, fallback models, a spend cap per reply, a step limit and
  extra request fields (JSON such as `{"temperature": 0.2}`).
- **Questions**: when an agent asks you something (Claude Code's
  `AskUserQuestion` tool, Codex CLI's questions, the built-in agent's), the reply shows the question with its options to
  click and a field for your own answer. Codex CLI keeps working, or waits, while its question is open; your answer
  goes into the running reply.
- **Plan mode**: in Plan (Claude Code, Codex CLI) and in Read only (API and local models) the agent changes
  nothing and ends with a plan, shown as a card. **Approve** moves the chat to the mode that edits files
  and the agent implements the plan; a rejection with a reason sends it back to planning. A single question is answered by the
  click. Several questions come one at a time, with **Previous** and **Next**
  and **Send** on the last one. An option's preview, when it has one, shows
  beside the options while you point at it or have it picked. **Skip** tells the model to carry on without an answer.
- **Permission prompts**: when an agent wants to run something its
  permission mode does not allow by itself (a shell command in Ask or Accept
  edits, a web fetch), the reply shows a card with the command, file or URL
  and **Allow once**, **Allow all this turn** (this and every other tool call
  until the reply ends go through without asking; questions still wait),
  **Always allow** (in this folder, where the CLI keeps such rules in the
  folder's settings, as Claude Code does in `.claude/settings.local.json`;
  for a Codex CLI command, Codex's own rule for commands that start the same
  way, in every folder, as its terminal's "don't ask again" does;
  else in this session) and **Deny**, with
  an optional reason for the model. The turn waits for your answer; a session
  that is not in view gets a toast and a dot in the sidebar. Needs Built-in
  tools on (the default). API and local models ask the same way for what
  their mode does not allow (a command or an edit in Read only, a file
  outside the session folder in Edit files); their **Always allow** lasts for
  the session.
- **Context and cache**: a context usage ring, and a warning before a message
  would re-send the whole conversation because the prompt cache expired.
- **Compaction**: when a conversation is compacted (the context filled up, or
  `/compact`), the chat stays one conversation: a line marks the place and
  says how much was dropped, and the summary the agent continues from is
  folded under it. `/compact` and **Compact conversation** work in Claude
  Code, Codex CLI and API provider chats (the built-in agent also compacts by
  itself when the model's context is nearly full); Gemini CLI compacts only
  in its own terminal, so there the command opens the Terminal view with
  `/compress`. By default Prompter also compacts an idle session a random 2
  to 5 minutes before its prompt cache expires, so taking it up hours later
  sends a summary instead of the whole conversation at the full price. It
  does so once per reply, only for sessions whose last turn ran in Prompter,
  with at least 40k tokens of context and a cache lifetime that is known:
  Claude Code's one-hour cache, an estimated 30 minutes for Codex CLI
  using an API key and for the OpenAI API,
  and for any other API provider the **Cache lifetime** you set on its card
  in Settings, Providers. The agent then knows the summary, not every
  detail. Turn it off under **Settings, Compact before expiry**.
  With ChatGPT sign-in, Codex chats show their age and skip idle compaction.
  Manual compaction and the **Compact at** setting still work.
- **Terminal pane** (Ctrl+J): tabs of your own shell in the session's folder.
- **Run a command from a reply**: a shell code block has a **Run** button, and a
  command written inline (`sudo fstrim -v /mnt/e`) a small play button after it.
  It runs in the terminal pane and the agent gets the output.
- **Browser pane** (Ctrl+Shift+B): open your local dev server next to the
  chat. Press **F5** in the page or address bar to reload the active tab.
  Pages run sandboxed in their own profile.
- **Built-in MCP server**: the agent can open, read and screenshot pages in the
  browser pane, run commands in a terminal you can watch and send you a
  notification. Turn it off in Settings. See [docs/MCP.md](MCP.md).
- **Themes**: RoeLite (near-black and gold, the default), Claude, Midnight,
  Paper, High contrast, Nord and Solarized, in dark and light. See
  [docs/THEMES.md](THEMES.md).
- **Providers**: Claude Code, Codex CLI, Gemini CLI and API or local
  models; the agent CLIs you have installed are on from the first start.
  See [Providers](#providers).
- **Settings editor** for a CLI's own settings file, in its provider's card
  under Settings, Providers (Claude Code's `~/.claude/settings.json`), with a
  backup before every change.
- **Automatic updates** with checksum (and on Windows, signature) checks.

## How to use

1. Start Prompter. The first time, check that the sidebar footer shows your
   account. If it says "Not signed in", click it and choose **Sign in**; that
   runs the CLI's own `claude auth login`.
2. Click **New Session**, choose a folder (or **No folder** for a scratch
   folder), pick a model and [instructions](#instructions), and type your
   message. Enter sends,
   Shift+Enter (or `\` at the end of the line, then Enter) adds a new line, Esc stops the reply.
3. Pick up any older session from the sidebar. Right-click it for more:
   open it in the terminal, pin, rename, archive, copy the resume command,
   open its folder or delete it.
4. Click the cost next to the model picker to see what the conversation cost
   per model, and how much of your plan limit it used.
5. Need the full CLI? Press Ctrl+` for the terminal view of the same session.

In **New Session**, the folder picker lists folders from recent chats. Type
part of a name or path to search, then use the arrow keys and Enter to
choose a match. You can also paste a full path and press Enter or click
**Browse**. The **x** beside a folder removes it from this list only.
Its files and chats stay in place. To bring it back, pick it again with
**Browse** or enter its full path.

Shortcuts: Ctrl+K new session, Ctrl+B sidebar, Ctrl+` chat or terminal view,
Ctrl+J terminal pane, Ctrl+Shift+B browser pane, Ctrl+Shift+G Git view,
Ctrl+Shift+E Code view, Alt+Up / Alt+Down jump to your previous / next message
in the chat, `/` slash commands, Ctrl+Z / Ctrl+Y undo and redo what you last did
in the sidebar (favourite, pin, archive, mark inactive or read, rename, delete,
reorder). On macOS use Cmd.

Up in an empty message box recalls your last prompt; Up and Down first move
through its lines, then to the older or newer prompt.

## Instructions

**Instructions** in the model menu under the message box picks the system
prompt a session runs with. It applies to the chat and the terminal view.
New sessions run under the provider's own prompt with nothing added (for API
and local models, which have none, the Prompter set). A choice made for a
new session belongs to the model selected then: every later new session
with that model starts with it, and other models keep theirs. The button
under the message box names the choice only when it is not the plain one.

![The Instructions menu open under the message box](screenshot-instructions.png)

- **Prompter's instruction sets**: system prompts that come with Prompter and
  work the same under every provider. **Prompter** is a provider-neutral set
  of working rules (read before changing, stay in scope, check the work, ask before
  anything hard to undo, report plainly). The others are that set plus a
  working mode, or stand alone:

  | Set | For |
  | --- | --- |
  | Prompter | Everyday coding work. What API and local models run under by default. |
  | Autonomous | Handing a task over: it decides for itself and reports at the end. |
  | Collaborative | Staying in the loop: plans first, small steps, offers choices. |
  | Plan first | Investigating and writing a plan to follow; changes nothing. |
  | Code review | Reviewing changes for bugs and risks; edits only when asked. |
  | Debugging | Finding the cause with evidence, then the smallest fix. |
  | Explain as you go | Learning from the work: the why and the trade-offs. |
  | Venice rules | The rules Venice adds for its own models (full answers, the prompt's language, no links it was not given), on any provider. |
  | Minimal | A few lines of rules, for small or local models. |
  | General assistant | Work that is not programming: writing, research, files. |

  Click the eye icon to read a set in full. Prompter adds the working folder,
  platform, date and provider at the end.
- **Session default** (an existing session): whatever the session started
  with.
- **Claude Code's own**, **Codex CLI's own**, **Gemini CLI's own**: the
  CLI's own prompt, unchanged. The default. A set or a custom prompt replaces
  it (Codex CLI keeps its base prompt and takes the text on top), so the
  agent then works by other rules than the ones its CLI ships with.
- **Claude Code CLI** and **Claude desktop app**: the exact system prompt the
  CLI recorded in your most recent session from that app. These show up once
  you have such a session. Click the eye icon to read the prompt, its blocks
  and the tools it offered the model.
- **Custom**: write your own system prompt. Copy one of the sets from its
  viewer to start from.
- **Add extra instructions**: text added at the end of whichever prompt you
  picked.

How a provider takes the instructions differs. Claude Code, Gemini CLI and the
built-in agent (API and local models) use them as the system prompt, in place
of their own. Codex CLI keeps its own base prompt and takes them as developer
instructions on top of it. With Gemini CLI, extra instructions need a set or
Custom under them, since its own prompt can only be replaced. Agents that a
session hands work to (other providers' agents) run under the Prompter set.

The choice for new sessions is remembered. In an open session you can switch
at any time: the new instructions apply from your next reply, and switching
means the whole conversation is re-read once instead of coming from the prompt
cache (the cache warning says so before you send).

## Providers

**Settings, Providers** lists where your models can come from. At the first
start the agent CLIs found on your computer are on; everything else is off
until you turn it on. Open a provider's card to see
what it needs, install or set that up, then turn it on.

- **Agent CLIs** (Claude Code, Codex CLI, Gemini CLI): the card shows whether the CLI was found and whether you are signed in,
  with an **Install** button when it is missing and, once it is on, **Sign in** and
  **Sign out** buttons that run the CLI's own commands in a terminal. Codex CLI is how a
  ChatGPT plan is used; Gemini signs in inside its own terminal view.
- **APIs and local models** (OpenAI, DeepSeek, OpenRouter, Venice, Google AI Studio,
  xAI, Mistral, Groq, Ollama, LM Studio): paste an API key and choose **Save
  key**, which also turns the provider on; there is nothing to install. Local
  servers need no key. Under **More settings** you can name an environment
  variable that holds the key instead; **Test
  connection** lists the models the endpoint offers. Change the base URL for
  a proxy or another host, and **Add an OpenAI-compatible endpoint** for
  anything else.

### Codex progress updates

Open **Settings > Providers > Codex CLI > Progress updates**. The choice
applies when Prompter starts the next Codex chat turn, including in an
existing chat.

- **Default** leaves updates up to Codex.
- **Descriptive** asks for brief updates at milestones, with key findings,
  decisions and next steps.
- **Detailed** asks for more frequent updates, including setbacks and
  test results. More updates can use more tokens.

These are requests for visible messages. Their frequency varies by task.
The **Thinking text** setting controls reasoning summaries separately.
Progress updates use the Codex app-server and leave terminal sessions alone.

![Codex CLI settings with Descriptive progress updates selected](screenshot-codex-progress.png)

### Installing tools

A provider whose CLI or local server is missing has an **Install** button on
its card, and so do the "not installed" bars above a new session and in the
Git view. **Other tools** at the end of the Providers section lists Git, the
GitHub CLI and Node.js the same way.

- The card shows the exact command before you click. It is the vendor's own
  installer where there is one (Claude Code, Ollama), otherwise your package
  manager: Homebrew on macOS, winget on Windows, apt, dnf, pacman or zypper on
  Linux, or npm for Codex CLI and Gemini CLI. When your computer has more than
  one way, pick one from the menu next to the button.
- The install runs in the Terminal view, as you. You see everything it prints
  and answer its questions yourself; a command that needs administrator rights
  says `sudo` and asks for your password there.
- When an agent CLI is installed, Prompter offers to sign in next.
- Codex CLI and Gemini CLI are npm packages. Without npm the card offers
  Node.js first. On Windows, Prompter calls the npm launcher directly (usually
  `npm.cmd`), so you can leave PowerShell's script policy unchanged. If an
  older version reports that `npm.ps1` cannot be loaded, run
  `npm.cmd install -g @openai/codex` in PowerShell for Codex, then check
  again in **Settings, Providers**.
  On Linux, when npm's own folder belongs to root, the install
  goes to `~/.local` instead of failing.
- If your computer has none of these, the card links to the tool's download
  page instead.

Prompter only starts the installer: it downloads nothing itself, and the list
of commands is fixed in the app.

With more than one provider on, the model menu under the message box lists
every provider's models in one list, under the provider's name: the one in
use first, the others folded until you open them or search. Picking a model
picks its provider with it. A session keeps the provider it started with
(its conversation lives there), so picking another provider's model from a
chat offers a new session in the same folder. The options and permission
modes below the list are those of the provider in use. **Use for new sessions**
on a card makes it the default.

API and local providers run through Prompter's built-in agent. Its modes:
**Read only** (reads and searches, no shell), **Edit files** (the default:
also creates and edits files inside the session folder and runs shell
commands, without asking) and **Full access** (also edits files anywhere and
can drive Prompter's window). What a mode does not allow is not simply
refused: the agent's call shows as a permission card in the reply, and you
allow it once, always for the session, or deny it (with Built-in tools off
there is nothing to ask through, and it is refused). The folder limit of
Edit files is on the agent's file tools, not on the shell: a command runs as
you and can reach whatever you can, so use Read only when the agent should
not run anything without asking.
"Always allow" answers are kept for the folder; the model menu lists them
under the permission mode, each with **Remove**.

The built-in agent reads, searches, edits (notebook cells too) and runs
commands, also in the background; fetches web pages; searches the web where
the service has a search of its own for your key (OpenRouter, Venice, OpenAI,
DeepSeek, Groq, xAI, Mistral, Google AI Studio; not Ollama or LM Studio);
keeps a todo list, asks you questions and runs sub-agents, whose rows above
the message box take a message for that agent. In Read only it presents a
plan for work that changes things: approve the card and the chat moves to
Edit files. Replies show their cost where prices are known (the service's
model list, Prompter's tables for OpenAI, xAI, Google AI Studio, Groq,
DeepSeek and Mistral Large, or the **Prices** you type on the provider's
card), and OpenAI, Groq and Venice show their rate limits in the usage menu.
There is no terminal view: there is no CLI to open. A model
needs tool calling to act on files; without it, it can only chat. An
`AGENTS.md` (or `CLAUDE.md`) in the folder is given to the model as project
instructions.

**Agents of other providers.** With Built-in tools on, a session can hand a
task to an agent of another provider when you ask ("have Codex review this
change", "ask the local model") or when another model suits the task. The
other agent works in the same folder, never with full access and without a
shell when it runs through the built-in agent, and appears as
its own session in the sidebar so you can see what it did. It uses that
provider's quota or credit. Turn this off under **Settings, Other providers'
agents**.

## Dictation

Click the microphone beside **Send**. The first time, pick a multilingual
Whisper model and confirm the download. **Base** (148 MB) is a good starting
point. **Tiny** (78 MB) uses less memory and runs faster. **Small** (488 MB)
favours accuracy.

![The local dictation model picker with Whisper Base selected](screenshot-dictation.png)

**Right-click the microphone** to change models between recordings. The
picker marks the current model **In use**. Select another and click **Use
model** or **Download**. Switching back to an installed model works offline.
You can also manage models in **Settings, Dictation**.

Click the microphone again to start recording. Allow microphone access if
asked. Click **Done** or the microphone to finish. With the cursor in the
message box, **Ctrl+Shift+M** (**Cmd+Shift+M** on Mac) starts and finishes
dictation. **Esc** cancels.

You can minimize Prompter and keep speaking. Recording and transcription
continue in the same draft. Restore the window to finish or cancel.
Recording ends after five minutes. Switching chats cancels dictation in
that message box.

Whisper detects the language on your computer. Words appear at the cursor
as you speak, replacing any selection. The latest phrase may change as
Whisper hears more. **Done** finishes the last words and leaves the draft
ready to edit. Typing into the live text stops dictation and keeps your
edits. **Esc** during dictation restores the original draft. After **Done**,
Undo removes the dictation in one step.

## On-device model

A small language model that runs on your own computer and does the small jobs
around a chat, the same way for every provider. It is off until you turn it
on: the card in the sidebar on first start, or **Settings, On-device model**.

- **Session names.** A new chat gets its short name from it, for every
  provider, without a request on your plan. If it gives nothing usable, the
  provider's own model is asked as before.
- **Suggested replies.** After a reply whose provider suggested no next
  message, it suggests one. **Tab** in the empty message box takes it.
  **Settings, Suggested reply** turns all suggestions off.

**Which model.** The card and Settings have a list of the models to choose
from. Each row, and the lines under the list, say what the model takes: the
memory while in use (GPU on Apple silicon, RAM elsewhere) and the size on
disk. Roughly:

| Model | Memory | Disk | |
| --- | --- | --- | --- |
| Qwen2.5-Coder 0.5B | 0.5 GB | 400 MB | Fastest; the default |
| Qwen3.5 0.8B | 1 GB | 560 MB | Newer, small |
| Qwen2.5-Coder 1.5B | 1.3 GB | 1 GB | Better answers |
| Qwen3.5 2B | 1.9 GB | 1.3 GB | Newer, better answers |
| Gemma 4 E2B | 4 GB | 2.8 GB | General, quick, more memory |
| Qwen3.5 4B | 3.6 GB | 3 GB | Newer, best answers; Apple silicon only |
| Gemma 4 E4B | 5.5 GB | 4.6 GB | General, better answers; Apple silicon only |
| Qwen2.5-Coder 7B | 5.5 GB | 4.7 GB | Best answers, slower; Apple silicon only |

All of them are Apache 2.0. If you had chosen a model that is no longer listed,
the default takes its place.

Choosing another one downloads it and deletes the one before.

With the default model, turning it on downloads 415 MB once: the model (Qwen2.5-Coder 0.5B, Apache
2.0) and llama.cpp to run it (MIT), each checked against a fixed checksum. It
uses about 115 MB of memory on a Mac with Apple silicon (about 350 MB where
it runs on the processor), is loaded only when something is asked of it and
unloaded after a minute without a request. It ends with Prompter, also when
Prompter crashes. Nothing it reads or writes leaves your computer. Turning it
off mid-download deletes the partial download; **Delete files** in Settings
removes everything.

It is a very small model: fast, but its names and suggestions are plainer than
a large model's. Untick a use under **Use it for** to go back to the
provider's own for that job.

## Code view

Ctrl+Shift+E (Cmd on macOS), or the `<>` button at the top right, opens the
Code view: the session's folder in an editor. The project tree is a column
next to the session list, the open files are tabs, the chat stays in a column on the right
(Cmd+Alt+C hides it) and the terminal pane sits under the editor. Click the
project name to open another folder or repository. The folder button above the
tree adds more folders next to it; search covers all of them. Right-click an
added folder to take it out again. Drag the tree's right edge to widen it when
names are cut off (double-click resets it). Right-click a file, folder or tab and
choose **View on GitHub** to open it in your browser, on the branch's upstream
(or the default branch).

**Finding things.** Press Shift twice (or Cmd+Shift+O) and type a file name;
`name:42` opens at a line. Cmd+E lists the recent files, Cmd+Shift+F searches
the text of the whole project, with match case, whole words, regular
expressions and file masks. Cmd+1 moves to the project tree, where typing
selects by name and the arrow keys show each file as you reach it. These are the IntelliJ keys; Editor settings (the gear above
the editor) switches to VS Code's and lists them all. On Windows and Linux the
IntelliJ keymap uses its Ctrl forms (Ctrl+Shift+N for a file, and so on).

**Into the prompt.**

- Select lines and press Cmd+Shift+L, or use the small bar that appears on a
  selection. A `[code-1]` reference is added to the message; the agent gets the
  file and the line numbers and reads them itself. Write around the token as
  you like: "make `[code-1]` use the helper in `[code-2]`".
- Cmd+Alt+N, or the + that shows in the margin next to a line, writes a note on
  the selected lines. Each note is its own line of the message. Go through a
  file leaving notes, then send them together, like a review.
- Right-click a file or folder in the tree (or drag it into the message box)
  to mention it as `@path`.
- The lines a message points at are marked in the editor. They follow the text
  while you edit, so the reference that is sent is where the code is by then.
  Click a mark in the margin to remove its reference.

**Saving and agents.** Files save by themselves after a pause in typing, and
always before a message goes out, so the agent reads what you see. When an
agent (or anything else) changes an open file, the editor shows the new text at
once. If you had unsaved changes in it, a bar above the editor offers Compare,
Load from disk and Keep mine.

**Git.** The tree and tabs colour changed, new and ignored files. Lines changed
since the last commit have a mark in the margin: click it for the old text and
Revert. Diff (above the editor) compares with the last commit, Blame shows who
last changed each line. The branch in the status bar opens the Git view.

**Code intelligence.** Completion, go to declaration (Cmd+B), find usages
(Alt+F7), rename (Shift+F6), problems and reformat (Cmd+Alt+L) come from
language servers on your computer. Prompter looks for them in the project's
`node_modules/.bin`, in its own data folder and on your PATH, and starts the
one for the kind of file you open, in the project folder. Editor settings,
Language servers shows what was found, installs the ones npm has (TypeScript
and JavaScript, Python, shell, YAML, PHP, Dockerfile) and takes your own
command for any server. A language server reads the project and may run its
build tools, the same trust an agent in that folder has; the switch at the top
of that list turns them all off.

**Refactoring.** With a language server running, Shift+F6 renames a symbol
everywhere it is used, in files that are open and files that are not. Renaming
a file or folder in the tree, or dragging it onto another folder, also rewrites
the imports that point at it. Ctrl+T (Refactor This) lists what the server
offers for the selection: extract function (Cmd+Alt+M), extract constant
(Cmd+Alt+V), move (F6), organize imports (Ctrl+Alt+O). Changed files are saved
straight away and the notice that follows has Undo.

Not there: a debugger, a test runner and replace across files.

## Git view

Press Ctrl+Shift+G, or the branch button at the top right, to open Git for
the session. In a session whose folder is a repository it opens that
repository; the same button or shortcut returns to the chat.

### The sidebar's top row

On the left: the eye button and New session. On the right: search, Stats and
Settings. Search opens a field over the whole row; it closes when you pick a
result (Enter opens the first one), press Escape or its x.

The eye button switches the whole window, whatever session is open:
**Prompts** (the sessions), **Git** (every repository) or **Code**. In Git
and Code the sidebar holds the repositories or the files in place of the
sessions. Opening a session, or pressing one of its view buttons, goes
back to that session's own view.

### The views of a session

The buttons down the right edge are three groups, top to bottom:

- **Prompt, Code, Git**: what the open session shows. A click shows that
  view alone. Ctrl+click (or Cmd, or Shift) adds a view beside the ones on
  screen, or takes it away again, so the chat, the editor and Git can be side
  by side.
- **Chat, Terminal view**: the form of the Prompt view, the chat or the same
  session in its own CLI.
- **Terminal pane, Browser pane**.

In Code, Git, or several views side by side, the session list is hidden to
give the views the room; Ctrl+B (or the sidebar button) shows it until you
go back to the chat alone. Each session remembers its views
and repository, so picking another session shows it as you left it. The
session details panel on the right opens with Ctrl+Alt+B.

The Git button has a dot while the session has changed files or commits; its
tip says how many, and a right click lists the session's repositories (each
with Changes, History, Actions and Code) and its commits.

A session's repositories are the one its folder is in and the ones it
committed in, edited files in or ran commands in, under its folder or outside
it. Other repositories that happen to sit under the same folder are not the
session's: they stay in the Git view's own groups. A git worktree (a separate checkout of the same repository
on its own branch) is tagged **worktree**; when the agent works in one, the
folder button under the message box names it beside the session's folder:

- In the Git view they are the first group of the repository list, named
  after the session, with branch and changed files. In the Code view the same
  group sits above the file tree; a click makes that repository the project.
  For a new session, the list is the chosen folder's repositories, the ones
  without work in them behind **Show n more**.
- Switching views keeps the repository: Code opens the one Git shows, Git
  opens the one Code shows. In Git, a double click on a changed file opens it
  in the editor.

When a session commits, its reply shows a **Committed** line with a **View
diff** link that opens the commit in History, also for repositories nested
inside the session folder. The **Git** button lists the session's commits.
Only commits the session made itself count: ids that a `git log` or `git push`
prints are not taken for its own.

![The Git view: repository list with favourites, changed files, a diff and the commit box](screenshot-git.png)

- **Repositories**: found next to the folders your sessions use, plus any you
  add. Filter by name or `owner/repo`. Right-click a repository (or open the
  toolbar's repository menu) to make it a favourite, or drag it onto
  **Favourites**: favourites get a gold icon and are
  listed first under **Favourites** as `owner/repo`. The toolbar's repository
  menu has a **Switch to** section with your favourites and the repositories
  you opened last.
- **Changes**: stage per file or per hunk, discard, ignore, and commit with a
  summary and description (Ctrl+Enter commits). Lists with thousands of
  changed files stay fast. Up and Down move through files and commits.
- **History, branches and pull requests**: commit history with unpushed
  commits marked, create, switch, merge and delete branches, and check out a
  pull request. Fetch, Pull and Push share one split button; one that is running
  goes on when you switch repository, with a spinner on its row.
  Right-click a file of a commit to open it in the Code view or
  the system's file manager, or on GitHub: the file at that commit, its change
  on the commit page, or its history.
- **Actions**: GitHub Actions runs with their jobs and logs; re-run or cancel.
- **Live updates**: while the Git view is open and the window is visible, the
  open repository is watched. Edits, commits, staging, branch switches and
  fetches show up within a fraction of a second, including ones made by an
  agent or in a terminal. Only that repository is watched, and folders git
  ignores are skipped. If a repository is too big to watch in full (more than
  5000 folders on Linux), Prompter checks it every few seconds instead.
- **Fast switching**: a repository you opened before shows at once, and
  hovering one in the list starts loading it. Prompter's own git reads never
  take git's lock, so they don't get in the way of an agent's git commands.
- **Commit identity**: the name and email row sits above the commit summary.
  Click it to see the GitHub account `gh` uses (switch accounts, or add one
  with `gh auth login` in a terminal), and to
  set the name and email for this repository or for all repositories.
  A repository with its own identity offers **Use global** to drop it.

Prompter only runs `git` and `gh`; it never reads your tokens. GitHub profile
pictures are the one extra request, see the [FAQ](FAQ.md#privacy-and-security).

## Commit checks

Prompter checks the commits its agents make, whichever provider and whichever
repository. By default a commit is refused when it credits an AI: a co-author
trailer, a "generated with" line, a session link, or an AI or bot as the
author. The agent sees why and commits again without it.

Settings, Commit checks sets how far it goes:

- **Off**, **Block AI credit lines** (the default), **Also AI typography in
  messages** (long dashes, curly quotes, emoji and anything not ASCII), **Also
  in the code being committed** (the lines a commit adds; `ALLOW_UNICODE=1 git
  commit ...` lets typography through for one commit).
- Who it covers: agents only, or also the Git view and the terminal tabs.
- The check on push, which looks again at every commit not pushed yet (one made
  with `--no-verify`, say) and at its author.
- Ticket and pull request numbers and `[skip ci]` in messages, the copyright
  sign, and rules of your own (`name|pattern`, an extended regular expression).

It works through git hooks of Prompter's own, which only the processes Prompter
starts are pointed at: no repository and no git config file is changed. A
repository's own hooks run after them, and a repository that has its own
`ai-tells.sh` hook keeps its own rules.

## Updates

Prompter checks GitHub Releases on launch and every hour. When a new version is
out it downloads it, checks it against the release's SHA-256 sums and installs it
in the background; the new version starts the next time you open Prompter, or
click **Restart now** in the banner. Turn this off with **Settings, Updates,
Install automatically**. A .deb or .rpm install, and macOS, still ask first.

**Settings, Updates, Update channel** picks what you get:

- **Latest release** (default): stable versions only.
- **Prerelease**: test builds published between releases, the newest changes first.

Details per platform are in [docs/UPDATES.md](UPDATES.md).
