# Prompter FAQ, privacy and security

Prompter is an independent project. It is not affiliated with, endorsed by or
sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic,
used here only to name the CLI that Prompter works with.

## Privacy and security

- **It only runs your own, unmodified `claude` binary.** Prompter does not
  bundle, patch or replace the CLI. Every model request comes from the CLI
  itself; Prompter never calls a model API.
- **It never reads your Claude credentials or tokens.** Sign in and sign out
  run the CLI's own `claude auth login` / `claude auth logout`. Prompter never
  reads, copies, stores or sends `~/.claude/.credentials.json`, the keychain or
  any OAuth token.
- **It is local only, with no network listener at all.** Prompter is one
  self-contained app: its window talks to the rest of the app internally, not
  over a local web server, so there is no port anything could connect to. The
  only way in from outside is the built-in MCP server's socket, which is local
  and per user (a file only your account can open, or a named pipe on
  Windows) and also needs a token. Apart from the CLI's own traffic, the
  `git` and `gh` commands the Git view runs, pages you open in the browser
  pane and the update check against GitHub, Prompter itself sends only one
  thing: in the Git view it fetches GitHub profile pictures
  (`github.com/<login>.png`) for the accounts `gh` is signed in to and for
  GitHub noreply commit emails. They are cached for a day in the data folder.
  The back end fetches them and hands them to the window as inline images,
  because the window itself is not allowed to load anything remote.
- **What it reads and writes:** session transcripts under `~/.claude/projects`,
  `~/.claude/settings.json` (written only when you change a setting, with a
  `*.prompter-backup` copy first), and from `~/.claude.json` only the model
  price cache and per-folder trust flags. Its own state (pins, archive,
  preferences, Git view favourites, cached profile pictures) lives in its data
  folder: `%APPDATA%\Prompter` on Windows,
  `~/.config/Prompter` on Linux, `~/Library/Application Support/Prompter` on
  macOS.

Costs are estimates: token usage from your transcripts priced at API rates. On a
subscription plan you are not billed these amounts.

Found a security problem? See [SECURITY.md](../SECURITY.md).

## Questions

### Is there a Claude Code GUI?
Yes, Prompter is one. It is a desktop app that drives the official Claude Code
CLI, so you get a chat window, a session list and cost tracking while keeping
everything the CLI does: your settings, `CLAUDE.md`, MCP servers, plugins and
hooks.

### Is there a Claude Code desktop app for Linux?
Prompter runs on Linux (x64 and ARM) as an AppImage, a .deb, an .rpm or a
tar.gz for a home-folder install, as well as on Windows and macOS.

### How do I see Claude Code cost per conversation?
Open the conversation in Prompter and look at the cost next to the model
picker. Click it for a breakdown by model with input, cache and output tokens.
The numbers are API-equivalent prices from the CLI's own price data.

### How do I see my Claude Code plan usage limit percentage?
The sidebar footer shows your 5-hour session and weekly limits as bars with
percentages, taken from the CLI. On a subscription plan Prompter also estimates
how much of your limit each conversation used.

### Is this allowed?
Prompter uses the official Claude Code CLI exactly as you would in a terminal:
your own installation, your own login, on your own computer. It does not touch
your credentials, does not call the model API itself and does not share your
account with anyone. Your use of Claude Code is still subject to Anthropic's
terms for your account, so check them if you are unsure.

### Does it work with an API key, Bedrock or Vertex?
Yes, whatever the CLI is set up to use. Plan limits only show for Claude plan
logins; costs show for every setup.

### Does it replace the CLI?
No. For Claude Code, Codex and Gemini, Prompter needs the CLI and uses it for everything. You can keep using
`claude` in your terminal; both see the same sessions.

### Does it support ChatGPT, Gemini, DeepSeek, Ollama or other models?
Yes, as providers you turn on in **Settings, Providers**:

- **Codex CLI** uses your ChatGPT plan (or an OpenAI API key) through OpenAI's
  own `codex` CLI, signed in the way that CLI signs in. **Gemini CLI** does the
  same for a Google account.
- **API providers** (OpenAI, DeepSeek, OpenRouter, Google AI Studio, xAI,
  Mistral, Groq) use an API key you paste in, and **Ollama** and **LM Studio**
  use models running on your own computer. You can add any other
  OpenAI-compatible endpoint. These run through Prompter's built-in agent,
  which can read, search and edit files in the session folder and, in Full
  access mode, run shell commands.

Only Claude Code is confirmed working. The others are marked *unconfirmed*:
they were written against each provider's documentation and need people who
use them to test and fix them. A ChatGPT or Gemini *subscription* only works
through that vendor's own CLI; an API key is billed per token by the provider.

### Where are my API keys kept?
In Prompter's data folder, in `secrets.json`, readable only by your user and
encrypted with your system keychain when there is one (Settings says which).
A key is sent only to that provider's base URL. It is never shown again in the
window, and the built-in agent's file tools can't read it. (In Full access
mode the agent runs shell commands as you, and those can reach anything you
can.) You can instead name an
environment variable (for example `OPENAI_API_KEY`) and store nothing.
Sign-ins of the CLI providers stay inside those CLIs; Prompter never reads
their credentials.

### Is it free?
Yes. MIT licensed and open source.
