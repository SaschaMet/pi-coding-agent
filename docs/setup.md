# Setup: install Pi from this repo on a fresh Mac

One ordered guide for a fresh macOS machine with `zsh`. Every step says what it does, why, the exact command, and how to check it.

- **Pi** is the coding agent CLI this repo configures. The **agent dir** is `~/.pi/agent`, Pi's global config and package folder.
- This repo is the **source of truth** for what Pi loads: skills, guards, agents, settings. `npm run pi:sync-global` (**push**) copies `.pi/` into the agent dir.
- Run every step in a normal terminal. Pi's own bash runs inside the `nono` sandbox, which cannot write the agent dir, so sync and secrets stay human steps.
- Linux differences appear as short notes where this repo documents them ([server-procedures.md](reference/server-procedures.md)).

Commands marked *unverified* could not be checked from this machine (Homebrew registry and vendor docs unreachable from the sandbox); the repo itself does not document them.

## 1. Prerequisites

| Tool | Why you need it | Command | Check |
| --- | --- | --- | --- |
| Node `>=22.19.0` | Runs Pi, the hooks, and the guards. The repo's `engines` field pins it. | `brew install node@22` (*unverified: formula name not checkable from here*) | `node -v` |
| `npm`, `git` | Install and clone. `npm` ships with Node. | — | `npm -v`, `git --version` |
| Docker Desktop | Runs the Headroom, Presidio, and Hindsight containers (step 8). | `brew install --cask docker` (*unverified*) | `docker ps` |
| `nono` `>= 0.82.0` | The OS sandbox for Pi's bash. Without it **every bash call in Pi is blocked** (fail closed). | `brew install nono` | `nono --version` |
| `gh` | GitHub CLI. Pi's sandbox reads its token only inside the `gh` guard, so log in outside Pi. | `brew install gh` (*unverified*) | `gh auth status` |
| `glab` (optional) | GitLab CLI, read-only from Pi through the `glab` guard (macOS). | `brew install glab` (*unverified*) | `glab --version` |
| `graphify` CLI | Code-graph tool: the `graphify` skill, the first-search guard (once the repo graph exists), and `pisync` need it. | see below | `graphify --version` |
| `jq` | The Hindsight start script and runtime cleanup read JSON with it (step 8). | `brew install jq` (*unverified*) | `jq --version` |
| `cmux` (optional) | Pane workers (agents drive cmux through the `cmux_orchestrate` tool; the nono sandbox denies its socket to bash, so run `npm run pi:sync-global` and restart after updating) and sidebar pills ([cmux-sidebar.md](reference/cmux-sidebar.md)). Needs macOS 14 or later. | `brew install --cask cmux` | `cmux --version` |

Install the graphify CLI with `uv` (the Python tool runner). The uv tool is named `graphifyy`; the command it installs is `graphify`:

```bash
brew install uv   # unverified: formula name not checkable from here
uv tool install graphifyy
```

*unverified: the `uv tool install` form is uv's standard CLI, not documented in this repo; the tool name `graphifyy` comes from [tool-upgrades.md](reference/tool-upgrades.md).*

Log in to GitHub in a normal terminal (sandboxed sessions cannot auth):

```bash
gh auth login
```

Optional, for pushes from inside Pi: create `~/.config/nono/pi-git-write.json` with the repos agents may push to — see [gates-and-guards.md](reference/gates-and-guards.md) (GitHub section).

Optional, for GitLab read access from inside Pi (macOS): log glab in once with a `read_api` token (a personal access token whose scope is `read_api`), then restart Pi so the sandbox grants the new config folder:

```bash
GLAB_CONFIG_DIR=~/.config/glab-cli glab auth login --insecure-storage --hostname <host> --stdin < tokenfile
```

glab 1.134 defaults to the macOS Keychain (unreachable from the sandbox) and to `~/Library/Application Support/glab-cli`, so the token must land in `~/.config/glab-cli` — the guard always sets `GLAB_CONFIG_DIR`. Inside Pi, `glab` is read-only (`mr view|list|diff`, `api` as GET). Details: [gates-and-guards.md](reference/gates-and-guards.md) (GitLab section).

**Linux notes:** install `nono` from the `.deb` on the nono releases page (`sudo dpkg -i`), then run `bash scripts/nono-probe.sh` from the repo; dot-env files must move to `~/.secrets/env/` (`scripts/server-env-relocate.sh`); `gh`, `git push`, and SSH fetch stay human steps. Details: [server-procedures.md](reference/server-procedures.md).

## 2. Install the Pi CLI

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Check: `pi --version` prints a version. Upstream docs: <https://pi.dev/docs/latest>.

If `pi` on `PATH` is a shim (this machine's cmux setup), call the real binary for subcommands: `~/.local/bin/pi update` (`~/.local/bin/pi` is pi's self-managed launcher, a link to `~/.pi/agent/bin/pi`).

## 3. Clone and install this repo

```bash
mkdir -p ~/Projects && cd ~/Projects
git clone https://github.com/SaschaMet/pi-coding-agent.git
cd pi-coding-agent
npm install
```

`npm install` runs `postinstall` (`scripts/patch-retry.ts`). It patches the LLM retry backoff in the repo copy and in the global Pi install. The patch is idempotent — rerun any time with `npm run pi:patch-retry`.

Check: `npm install` exits 0.

## 4. Install the Pi packages

Sync does **not** install packages. `.pi/settings.json` tracks the global package list under `globalPackages`: 11 npm packages and one local file. Install each npm package (exact names from `globalPackages`):

```bash
pi install npm:@tintinweb/pi-subagents
pi install npm:@raquezha/noheadroom
pi install npm:pi-spark
pi install npm:@juicesharp/rpiv-ask-user-question
pi install npm:@juicesharp/rpiv-todo
pi install npm:pi-lens
pi install npm:pi-cache-optimizer
pi install npm:pi-insomnia
pi install npm:pi-claude-bridge
pi install npm:pi-compact-tools
pi install npm:pi-zentui
```

| Package | Purpose |
| --- | --- |
| `@tintinweb/pi-subagents` | `Agent`, `get_subagent_result`, `steer_subagent` (delegation) |
| `@raquezha/noheadroom` | Headroom compression-proxy integration |
| `pi-spark` | Session recap and title generation (configured by `.pi/spark.json`) |
| `@juicesharp/rpiv-ask-user-question` | Ask-the-user tool |
| `@juicesharp/rpiv-todo` | Todo tool |
| `pi-lens` | Code intelligence (symbol search, module reports, LSP) |
| `pi-cache-optimizer` | Prompt-cache tuning |
| `pi-insomnia` | Keeps the machine awake during runs |
| `pi-claude-bridge` | Claude models through Claude Code (step 7) |
| `pi-compact-tools` | Compact-tools UI; three local patches (`.pi/patches/`) change its colors and working row |
| `pi-zentui` | The Zentui terminal UI; the `my-dark` theme and `zentui.json` footer settings need it |

The 12th entry, `./local-packages/pii-redaction.ts`, is a file in this repo — sync copies it (step 5). No install command.

A fresh clone gets its packages through the global settings: the sync (step 5) writes `globalPackages` into `~/.pi/agent/settings.json` under `packages`, and Pi installs global packages from there — nothing installs `<repo>/.pi/npm` any more.

Check: `pi list` shows all 11 packages. The first Pi start re-applies the local patches (`.pi/patches/`) and asks for one restart; check any time with `npm run pi:package-patches -- check`. One patch also targets Pi itself, `@earendil-works/pi-coding-agent`: it lands in the release install under `~/.pi/agent/install/releases/`, the binary `pi` on PATH runs from, and gives you `pi -o` as a short alias for `pi --orchestrator`.

## 5. Push the config into the global runtime

Pi loads this stack only after the push. Push mirrors `.pi/` onto `~/.pi/agent` and **deletes global files the project lacks** — pi's self-managed `install/` and `bin/pi` are never touched — so always dry-run first:

```bash
npm run pi:sync-global -- --dry-run
```

Read the `Would update` and `Would delete` lists. A fresh machine has no global files, so the delete list is empty. A push with pending deletes stops before writing anything; rerun it with `--allow-delete` only when the deletions are expected. Push refuses to run if the security policy (`.pi/security/policy.ts`) fails to load, so a broken policy never reaches the agent dir.

```bash
npm run pi:sync-global
```

Check: `ls ~/.pi/agent/extensions` lists `sandbox-bash.ts` and the other guards. Run `npm run smoke` in the repo; it exits 0 with no drift.

## 6. Per-machine files

Sync never writes these. Create each by hand; each subsection says what breaks without it. Run repo-relative commands from the repo root (`~/Projects/pi-coding-agent`). Anonymized example files for eight of them (6.1, 6.3, 6.4, 6.5, 6.7, 6.10, 6.11, 6.13); step 6.12 is a snippet file that lives in [examples/machine-config/](../examples/machine-config/README.md) — append it, done.

A dialog guards protected config — the entries of any `.pi` folder (and of `~/.pi/agent`) that later sessions load, execute, or route: `extensions/`, `nono/`, `security/`, `bin/`, `npm/`, `local-packages/`, `settings.json`, `agents/`, `subagents.json`, `mcp.json`, `mcp-adapter.json`, `models.json`, `model-roles.json`, `patches/`, `headroom/`. When a Pi session edits one, the dialog asks: "Allow once", "Allow config edits for this session", or "No" (the dialog waits until answered; a dismissal blocks the edit with `NEEDS_HUMAN`). Subagents and print-mode runs get no dialog: without a matching human-owned delegation file (`~/.config/pi/delegations/*.json`, whose `editPaths` pre-approve exact hits; step 6.11) they are blocked with `NEEDS_HUMAN`, so approve such edits in an interactive session or grant them by delegation file. Sandboxed bash cannot write them at all. The entry list and every rule: [configuration.md](reference/configuration.md) (Protected config).

### 6.1 Model providers — `~/.pi/agent/models.json`

Holds your providers and their plain-text API keys. Never commit it. The repo ships a placeholder template (`.pi/models.json`, an LM Studio entry) you can start from.

```bash
mkdir -p ~/.pi/agent
```

```json
{
  "providers": {
    "iqRouter": {
      "baseUrl": "https://<host>/v1",
      "api": "openai-responses",
      "apiKey": "<your-key>",
      "models": [{ "id": "grunt", "name": "Grunt", "reasoning": true }]
    }
  }
}
```

- The synced `settings.json` sets the default to provider `iqRouter`, model `grunt`, and enables `zai/glm-5.[3-9]*`, `claude-bridge/claude-*-5-[2-9]*`, and `iqRouter/*` models. Keep the provider names so the shipped default resolves. Your own `defaultProvider`, `defaultModel`, `enabledModels` and `theme` in `~/.pi/agent/settings.json` survive a push: a value the global file already has stays, and the repo value is the first-install default; only the package list (the repo's `globalPackages` merges into the global `packages`) and `lastChangelogVersion` are per-machine besides ([configuration.md](reference/configuration.md)). To change the default for a fresh machine, change `defaultProvider`/`defaultModel` in this repo's `.pi/settings.json` in your clone and push. For one session pick with `/model` (it never changes the startup default); for one run use `pi --model <pattern>`.
- Where keys come from: iqRouter is the owner's internal gateway — ask the owner for its `baseUrl` and key. Pi's built-in providers (per Pi's own providers.md, linked below): z.ai — `ZAI_API_KEY`, or `ZAI_CODING_CN_API_KEY` for the China plan (provider ids `zai` and `zai-coding-cn`); Anthropic — `/login` (OAuth or API-key flow, saved to `auth.json`) or `ANTHROPIC_API_KEY`; OpenRouter — `/login openrouter` or `OPENROUTER_API_KEY`. `claude-bridge` needs no key: install Claude Code and log in ([step 7](#7-claude-models-optional)). LM Studio is optional and local (no real key).
- The Hindsight start script reads the `iqRouter` entry's literal `apiKey` and `baseUrl` (step 8). A key starting with `!` (a command reference) is ignored there.
- Thinking levels are not part of the synced settings. Set them per session with `pi --model <provider>/<model>:<level>`, or per role in `.pi/model-roles.json` (synced; a role's `thinking` is one fixed level or a list of allowed levels, the first is the default).
- Changing one non-secret field (for example `maxTokens`)? Run `npx tsx scripts/model-field-set.ts --provider <id> --model <id> --field maxTokens --value <number>` in a normal terminal — you run it yourself, because agents are denied this file (it holds plain-text keys) and the deny stays. The script accepts only an allow-list of non-routing, non-secret fields (`name`, `maxTokens`, `contextWindow`, `reasoning`, `cost.input`, `cost.output`, `cost.cacheRead`, `cost.cacheWrite`), validates the value before writing, and writes atomically (temp file plus rename), so a failed run never leaves a half-written file. Routing fields (`baseUrl`, `api`, `headers`, …) and `apiKey` are refused with a reason: a tampered `baseUrl` would send every later prompt to an arbitrary endpoint, and no key is needed for that — edit those by hand. Use `--override <id>` instead of `--model <id>` to change metadata of a built-in model (it writes `modelOverrides`).

Check: start `pi` in a project and run `/model`; your provider's models are listed. Full schema: [providers.md](../node_modules/@earendil-works/pi-coding-agent/docs/providers.md) (after `npm install`).

### 6.2 Login state — `~/.pi/agent/auth.json`

Pi's own login and provider-auth flows write it. Nothing to create; if a provider login flow runs, the file appears by itself.

### 6.3 Subagent scheduling — `~/.pi/agent/subagents.json`

Without `"schedulingEnabled": false` here, **every `Agent`/`SubagentWorkflow` call in any repo other than this one is blocked** (the skill-audit gate fails closed; this repo's own `.pi/subagents.json` covers only itself, and sync excludes the file).

```bash
printf '{ "schedulingEnabled": false }\n' > ~/.pi/agent/subagents.json
```

Check: in another repo, ask Pi to spawn a subagent; the call starts instead of refusing.

### 6.4 Skill import target — `~/.pi/agent/skill-import.json`

`/skill-import` installs new skills into the repo named here. Without the file it refuses to run.

```bash
printf '{ "libraryRepo": "%s" }\n' "$HOME/Projects/pi-coding-agent" > ~/.pi/agent/skill-import.json
```

Check: run `/skill-import` in a Pi session in this repo; it answers with a usage/path error (not a config error).

### 6.5 Extra sandbox grants — `~/.config/nono/pi-local.json` (optional)

The one per-machine file that widens Pi's standing bash read reach and the file tools' write reach: a write entry (`allow`, `write`, `allow_file`, `write_file`) also passes `write` and `edit` with no prompt. You own it; agents never write it. Grants only — any other key, a `deny` change, or invalid JSON blocks bash.

```json
{
  "filesystem": {
    "read": ["/Users/you/Notes"],
    "read_file": ["/Users/you/notes.txt"]
  }
}
```

Allowed keys under `filesystem`: `allow`, `read`, `write`, `allow_file`, `read_file`, `write_file` (each a list of paths). nono accepts patterns in an entry, but the boundary guard compares paths literally, so a pattern entry is honoured by bash and ignored by the file tools. Check: `/sandbox` in Pi shows `pi-local.json: loaded` with the extra paths.

### 6.6 PII redaction key — `~/.local/state/pi-pii-redaction/hmac.key`

The redaction tags values with an HMAC of the content; the key makes tags reversible across sessions. The package **creates the key itself** on the first private session (32 random bytes, mode 0600, folder 0700 — `.pi/local-packages/pii-redaction.ts`). Without a usable key, private sessions withhold all new text.

Creating it by hand is optional (32 raw bytes — **not** `openssl rand -hex 32`, which writes 64 bytes and fails the check):

```bash
mkdir -p ~/.local/state/pi-pii-redaction
openssl rand 32 > ~/.local/state/pi-pii-redaction/hmac.key
chmod 600 ~/.local/state/pi-pii-redaction/hmac.key
```

Deleting the key changes every tag; start a new session after that. Details: [pii-redaction.md](reference/pii-redaction.md).

### 6.7 Hindsight config — `~/.hindsight/coding-agent.json`

Server URL and API token for the memory server. Copy the reference file and put the token in:

```bash
mkdir -p ~/.hindsight
cp docs/reference/hindsight/coding-agent.json ~/.hindsight/coding-agent.json
TOKEN="$(openssl rand -hex 32)"
jq --arg t "$TOKEN" '.apiToken = $t' ~/.hindsight/coding-agent.json > ~/.hindsight/coding-agent.json.tmp
mv ~/.hindsight/coding-agent.json.tmp ~/.hindsight/coding-agent.json
chmod 600 ~/.hindsight/coding-agent.json
```

Do not set `optInPaths`, `bankId`, or `bankIdTemplate` in it — the repo's wrapper owns those. The server and runtime install are step 8. Without this file the memory stack stays off. Full setup: [hindsight.md](reference/hindsight.md).

### 6.8 MCP gateways — shared Docker servers

`.pi/mcp.json` points its `context7` and `fetch_web_search` servers at long-lived gateways on `127.0.0.1:8812`/`8813` that need a bearer token.

Prerequisite: Docker Desktop with the MCP Toolkit, so the `docker mcp` CLI exists, and two profiles with the IDs `context7` and `fetch_web_search`. The gateways run `docker mcp gateway run --profile context7` / `--profile fetch_web_search` (`scripts/mcp-gateway-run.sh`); the installer below writes the token and launchd plists — it never creates the profiles. In a normal terminal (the docker guard refuses `docker mcp` inside Pi's sandbox), create them with `docker mcp profile create` (see `docker mcp profile create --help` for the flags; add the Context7 server to `context7` and the fetch and web-search servers to `fetch_web_search`), or in Docker Desktop → MCP Toolkit. Check: `docker mcp profile list` shows both IDs (the owner's machine also lists `playwright`, which `.pi/mcp.json` ships disabled).

One-time install (writes `~/Library/LaunchAgents`; run outside Pi):

```bash
scripts/mcp-gateways-install.sh --dry-run   # review
scripts/mcp-gateways-install.sh             # creates the token and plists, loads them
```

The token is created for you at `~/.config/pi-mcp-gateway/token` (mode 0600). Without the install, those two MCP servers fail. The repo ships no `atlassian` server: if you use Jira or Confluence, add your own entry to `~/.pi/agent/mcp.json` and enable it with `/mcp` (a push keeps a server only that file names, and your entry wins on a name clash). Details: [mcp-gateways.md](reference/mcp-gateways.md).

### 6.9 Security guard — one-time machine setup

The machine-wide guard scans every commit and every Claude Code tool call for secrets and env-file reads. Sync ships the files to `~/.pi/agent/security/`; git and Claude must be pointed at them once, by hand (needs Node 22.18+, which you have).

1. Check that no global hook path is set (the output must be empty):

   ```bash
   git config --global --get core.hooksPath
   ```

2. Point git at the synced hooks and ignore file:

   ```bash
   git config --global core.hooksPath ~/.pi/agent/security/git-hooks
   git config --global core.excludesFile ~/.pi/agent/security/gitignore-global
   ```

3. Add the Claude hook to `~/.claude/settings.json` (create the file if missing). Append to the existing `PreToolUse` and `UserPromptSubmit` arrays; leave every other key as it is:

   ```json
   {
     "hooks": {
       "PreToolUse": [
         { "matcher": "*", "hooks": [{ "type": "command", "command": "/usr/bin/perl -e 'alarm shift; exec @ARGV' 25 node \"$HOME/.pi/agent/security/guard-cli.ts\" || exit 2", "timeout": 30 }] }
       ],
       "UserPromptSubmit": [
         { "hooks": [{ "type": "command", "command": "/usr/bin/perl -e 'alarm shift; exec @ARGV' 25 node \"$HOME/.pi/agent/security/guard-cli.ts\" || exit 2", "timeout": 30 }] }
       ]
     }
   }
   ```

Check (read-only; exit 0 when installed, 1 with the commands above when not):

```bash
node ~/.pi/agent/security/check-install.ts
```

Details: [sync-pi-config.md](../scripts/sync-pi-config.md) (Security Guard) and [security-guard-repo-setup.md](reference/security-guard-repo-setup.md).

### 6.10 UI — `zentui.json` and theme

The synced settings select the theme `my-dark`; `pi-zentui` (step 4) renders it. Restore the per-machine UI files from the reference copies:

```bash
cp docs/reference/ui-config/zentui.json ~/.pi/agent/zentui.json
mkdir -p ~/.pi/agent/themes
cp docs/reference/ui-config/my-dark.json ~/.pi/agent/themes/
```

Check: start `pi`; the footer and colors match [ui-customization.md](reference/ui-customization.md). Without the files you get the default UI — nothing breaks.

### 6.11 Outside-sandbox delegations — `~/.config/pi/delegations/*.json` (optional)

The `run_outside_sandbox` tool runs one command outside nono. In an interactive session it asks you with a dialog, unless a loaded skill's approved `pi-permissions.json` covers the command. Subagents, print-mode runs and cmux workers get no dialog: they run a command only when a delegation file you own covers it, else the refusal ends with `NEEDS_HUMAN`. You own the folder; the sandbox cannot write `~/.config`, and file-tool writes there are vetoed.

```bash
mkdir -p ~/.config/pi/delegations && chmod go-w ~/.config/pi/delegations
cp -n examples/machine-config/pi-delegations/example.json ~/.config/pi/delegations/worktree-prune.json
chmod 600 ~/.config/pi/delegations/worktree-prune.json
```

Edit `expires` (a real ISO-8601 date, a few hours or days ahead) and `cwdRoots`. Delegation files are for expiring grants; standing grants — commands and editPaths with no expiry — belong in the agent policy file (step 6.13). Missing, expired, unsafe (group- or world-writable, not yours) or invalid files grant nothing. Never delegate `bash`, `npm`, `npx`, `node` or `make` commands: they run files an agent can edit. As shipped (`"subagents": false`) the file covers print-mode runs only; set `"subagents": true` to cover subagents and cmux workers too. Check: `pi -p "use run_outside_sandbox to run: git worktree list"` from the checkout in `cwdRoots` runs without a dialog, and a line appears in `~/.config/pi/audit/run-outside-sandbox.jsonl`. Without the file nothing breaks; you answer the dialog instead. Schema and rules: [gates-and-guards.md](reference/gates-and-guards.md) ("Run outside sandbox").

### 6.12 Telemetry off-switches — `~/.zshenv`

Several tools in the stack report home, and some of them ignore the switch in their own app settings — the cmux CLI sends Sentry error reports even with "Send anonymous telemetry" off. Pi's sandbox has network, so the sandbox profile sets every off-switch for each sandboxed command. Outside the sandbox nothing sets them, so your own shells and any Claude Code hooks run outside Pi keep reporting. Set them once per machine:

```bash
cat examples/machine-config/zshenv.snippet >> ~/.zshenv
launchctl setenv CMUX_CLI_SENTRY_DISABLED 1
launchctl setenv CMUX_CLAUDE_HOOK_SENTRY_DISABLED 1
launchctl setenv DO_NOT_TRACK 1
launchctl setenv DISABLE_TELEMETRY 1
launchctl setenv DISABLE_ERROR_REPORTING 1
launchctl setenv HOMEBREW_NO_ANALYTICS 1
launchctl setenv GRAPHIFY_QUERY_LOG_DISABLE 1
```

`launchctl setenv` covers apps started from the Dock until logout. Also turn off "Send anonymous telemetry" in the cmux settings: the app switch covers only the app.

Pi's own path is already covered. The Claude Code bridge sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` on every Claude Code child it spawns, and deliberately not on Pi's own process environment. The snippet matters for your own shells and for Claude Code hooks run outside Pi. In Claude Code, `DISABLE_TELEMETRY` and `DO_NOT_TRACK` also turn off feature-flag fetching, so sessions started remotely cannot be taken over.

`HOMEBREW_NO_ANALYTICS` and `GRAPHIFY_QUERY_LOG_DISABLE` pin the off state, so a later config change cannot turn it on. Homebrew analytics are on by default unless `HOMEBREW_NO_ANALYTICS` is set or `brew analytics off` was run; graphify's query log is opt-in.

Three stronger switches are your choice, because each changes behaviour beyond telemetry:

```bash
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1   # bundles telemetry, error reporting, auto-updates, /feedback, release notes and availability checks
export DISABLE_AUTOUPDATER=1                        # stops background Claude Code updates; manual `claude update` still works
export GH_NO_UPDATE_NOTIFIER=1                      # stops gh's daily version check
export GH_NO_EXTENSION_UPDATE_NOTIFIER=1            # stops gh's daily extension version check
```

Check: in a new terminal tab, `echo $DO_NOT_TRACK` prints `1`.

Every name here is the vendor's documented switch, so the revert is trivial: unset one and that tool's reporting turns back on.

### 6.13 Agent policy — `~/.config/pi/agent-policy.json` (optional)

One file only you can edit says what agents may do on their own, per project checkout. Four entries live in it:

- **Orchestrator mandate** (`defaults.mandate`): a session you start yourself in a terminal with `--orchestrator`, on any model, passes `run_outside_sandbox` dialogs by itself while you are away. `pi -o` is a local short alias for that flag — a patch on Pi's CLI shim, re-applied after an update by `npm run pi:package-patches -- apply` ([configuration.md](reference/configuration.md), `.pi/patches/`). Forgot the flag? Type `/orchestrator` in the running session: it grants the same after the same checks; `/orchestrator off` takes it back. A passed command runs inside a write fence (writes only in the call's git checkout and temp folders, macOS only). **Version 1 passes only `git` and `gh`:** a call passes only when every segment is a `git` or `gh` command joined by `&&`, `||`, `;` or a newline, and a script passes only when every line is one. Everything else asks. Deletes, merged cleanup and PR merges are denied by default; a project entry can allow them for one repo, pinned to its `owner/repo`. Hard classes — a program other than `git` or `gh`, a pipe, a redirect, a background job, a shell keyword, trust stores, privilege, unrecoverable forms, default-branch pushes, uploads, security PR merges — always ask, and no file content can lift them. Leads, workers and subagents get nothing from it.
- **Project commands** (`projects.<path>.commands`): exact commands that run outside the sandbox without a dialog on the no-UI route, and — exact entries only, in a proven orchestrator session — on the interactive route. That interactive route runs the command raw, outside the fence; an accepted risk bounded by the exact-only list, the orchestrator proof, the project path, the rate limit and the audit. Keep the list short.
- **Config edit paths** (`projects.<path>.editPaths`): standing pre-approval for exact writes to protected config inside the named paths, so subagents and print-mode runs are not blocked on them.
- **Overlay links** (`projects.<path>.overlays`): the private repos (overlays) whose skills, agents and docs load in this checkout only. `/overlay link <path> --project` writes this key; it never creates a project key, because every key is a mandate root. An overlay link grants no command and no edit path.

```json
{
  "projects": {
    "~/Projects/example-project": {
      "overlays": ["~/Projects/example-overlay"]
    }
  }
}
```

Absent `defaults.mandate`, the mandate is off — the file may carry commands and editPaths alone.

Create the file from the example (replace the project keys, the `github` entry and the `expires` placeholder with your own — until you do, the file is invalid and grants nothing):

```bash
mkdir -p ~/.config/pi
cp -n examples/machine-config/pi/agent-policy.json ~/.config/pi/agent-policy.json
chmod 600 ~/.config/pi/agent-policy.json
```

The file is yours alone: the sandbox cannot write `~/.config`, and the loader checks owner, mode, symlink and location like a delegation file — anything off turns every grant in it off. Only a session you start yourself qualifies for the mandate (a pane booted through `cmux_orchestrate` carries the worker marker and fails the proof). Check: `/mandate status` prints `file ok` and `proof ok`; an allowed `git fetch` runs with no dialog and a `mandate ran:` notice; `/mandate off` brings the dialog back. Turn it off any time: delete the file (that removes the commands and editPaths grants too), set `defaults.mandate.enabled: false`, or `/mandate off`. Without the file nothing breaks — you answer the dialogs yourself. Rules, the fence and residual risks: [gates-and-guards.md](reference/gates-and-guards.md) ("Agent policy file", "Orchestrator mandate").

### 6.14 Cache warming for subscription models — `~/.pi/agent/models.json` promptCache metadata (optional)

Pi's built-in cache warmer keeps an idle session's prompt cache alive by re-sending the last request with a one-token output cap just before the declared cache lifetime expires — for up to 30 minutes of idling. It only arms when the model declares a `promptCache` lifetime, and for the two subscription providers that metadata is not there out of the box: the z.ai catalog declares none, and the claude-bridge models need the repo's package patch (applied automatically at session start, see [configuration.md](reference/configuration.md), `.pi/patches/`) plus a per-machine TTL override. Without it, a long session that sits idle re-bills its whole prompt on your next message — the `Cache miss after Xm idle: Nk tokens re-billed` notices.

Set the metadata once, in a normal terminal (agents are denied models.json because it holds plain-text API keys):

```bash
bash scripts/cache-warm-metadata.sh
```

It writes `promptCache: {"short": 900, "long": 900}` (15 minutes, both tiers — the value this repo measured for z.ai's implicit cache; either tier applies, whichever `PI_CACHE_RETENTION` selects) into `modelOverrides` for the glm models under `zai` (and `zai-coding-cn` when that provider exists) and for the three Claude models under `claude-bridge` (that section is created when missing). The script never echoes the file, validates before and after, writes atomically, keeps the file mode, and makes **no backup on purpose** — a backup next to the keys could be pulled into the repo by a sync; the printed `old modelOverrides` block is the undo record. Undo with `bash scripts/cache-warm-metadata.sh --remove` (deletes only this script's keys).

Check it worked: start a session on a claude-bridge model with a large context (100k+ tokens), run `/session` — the cache-warming line must not say `cache lifetime unavailable` — then leave it idle ~6 minutes: a `Cache warming: $x` notice appears and the next prompt is served from cache instead of re-billing. Warming covers idles up to 30 minutes (a pi limit, not configurable here). z.ai's implicit cache is best-effort with no published TTL (z.ai FAQ: retention "has not yet been announced"), and pi does not warm z.ai models (pi's own economics declines them), so z.ai sessions should budget for full re-bills after multi-minute idle — a 400k prompt re-bills ~485 credits; the z.ai metadata stays and is harmless. `scripts/model-field-set.ts` cannot set these fields (`promptCache` is on its refused list — it changes what requests carry), which is why this script exists separately.

A/B experiment (optional): `bash scripts/cache-warm-metadata.sh --cache-control` additionally writes `compat.cacheControlFormat: "anthropic"` into the glm models' overrides — never the claude-bridge models (the bridge is not an OpenAI-completions API). With it set, pi's OpenAI-completions transport adds an Anthropic-style `cache_control: {"type": "ephemeral"}` field in three places of the request body: on the system message's text content part, on the last tool definition, and on the last conversation message's text part (`applyAnthropicCacheControl` in pi-ai's openai-completions transport). z.ai documents no such parameter for its OpenAI-compatible endpoint and no evidence exists that it is honored, so treat it as an experiment, not a fix: run it, use z.ai sessions normally for a day, and compare the `Cache miss` notices and `usage.prompt_tokens_details.cached_tokens` before/after. Undo with `--remove` — it drops this script's model entries whole, promptCache and compat together.

## 7. Claude models (optional)

Use Claude models inside Pi through Claude Code:

1. Install Claude Code and log in: run `claude` and follow the prompt.
2. The bridge is already installed (step 4).
3. Start `pi`, run `/model`, and pick a `claude-bridge/...` model.
4. Optional, once: the cache-warming metadata above ([6.14](#614-cache-warming-for-subscription-models--piagentmodelsjson-promptcache-metadata-optional)).

Optional config: `~/.pi/agent/claude-bridge.json` (per-machine, never synced). Docs: <https://www.npmjs.com/package/pi-claude-bridge>.

## 8. Optional stacks

All three run in Docker on localhost. Start them before the first session if you want them.

**Headroom** — compression proxy on `127.0.0.1:8788`. An optimization: Pi works without it and prints a warning.

```bash
npm run headroom:up
curl -fsS http://127.0.0.1:8788/health
```

Stop: `npm run headroom:down`. Step 5's push already wrote the `autoStart: false` guard, so the extension never spawns a competing native proxy. How it works: [Headroom-Readme.md](../Headroom-Readme.md); failure modes: [noheadroom.README.md](../noheadroom.README.md).

**Presidio** — local PII analyzer (English + German) on `127.0.0.1:5002`, used by redaction. Off by default; a session started with `pi --private` (or `npm run agent:private`) turns redaction on.

```bash
npm run presidio:up    # first run builds the image (~1.5 GB)
curl -fsS http://127.0.0.1:5002/health
```

Stop: `npm run presidio:down`. Check in Pi: `/pii status` reports `on` in a private session. Details: [pii-redaction.md](reference/pii-redaction.md).

**Hindsight** — memory server on `127.0.0.1:8888` (web UI on `9999`). Needs the config from step 6.7 and the `iqRouter` key from step 6.1.

```bash
npm run hindsight:up
```

The start script returns **without waiting** for the server (by design: Pi must not wait), so a health check run immediately after it fails on a first start. Retry until the container boots:

```bash
curl -fsS -m 5 --retry 10 --retry-connrefused http://127.0.0.1:8888/health
```

If it never answers: run `bash scripts/hindsight-up.sh` in a normal terminal and read the stderr — every warning line starts with `hindsight-up:` and names the missing piece (Docker not running, the iqRouter `baseUrl`/`apiKey` missing from `~/.pi/agent/models.json`, or the `apiToken` missing from `~/.hindsight/coding-agent.json`). The script exits 0 even when it skips startup, so a clean `npm run hindsight:up` is not proof the server runs; `docker logs -f hindsight` shows the server side.

Then install the official runtime and keep the repo's wrapper as the only loader:

```bash
npx @vectorize-io/hindsight-coding-agents@0.8.8 install pi --server self-hosted --api-url http://127.0.0.1:8888
jq '.extensions |= map(select(contains("coding-agents") | not))' ~/.pi/agent/settings.json > ~/.pi/agent/settings.json.tmp && mv ~/.pi/agent/settings.json.tmp ~/.pi/agent/settings.json
cp -R ~/.pi/agent/skills/hindsight-coding-agent .pi/skills/
```

Run the `cp -R` before the next `npm run pi:sync-global` — a push without the copy deletes the global skill. Repos opt in per project: a `piSettings.json` with `{ "useMemory": true }` at the repo top folder (this repo ships one). Full guide: [hindsight.md](reference/hindsight.md).

Optional machine tools: `scripts/wt-deps-install.sh` (worktree dependency reuse) and `scripts/worktree-gc-install.sh` (daily stale-worktree cleanup) — see [wt-deps.md](reference/wt-deps.md) and [worktree-gc.md](reference/worktree-gc.md).

## 9. Shell setup

Add to `~/.zshrc`. `PI_CODER_REPO` is where you cloned the repo:

```zsh
export PI_CODER_REPO="$HOME/Projects/pi-coding-agent"

# Run the global pi binary. Refuse to start in $HOME.
picoder() {
  if [[ "$PWD" == "$HOME" ]]; then
    echo "Refusing to start from \$HOME. cd into a project directory."
    return 1
  fi
  local pi_bin
  pi_bin="$(whence -p pi)" || return 1
  "$pi_bin" "$@"
}

# Start Headroom (if needed), then PI.
pi() {
  "$PI_CODER_REPO/scripts/headroom-up.sh" --quiet
  picoder "$@"
}
```

Reload: `source ~/.zshrc`. The `pisync` helper (link skills into Claude Code, Codex, Copilot) is optional: see the README section "Syncing Skills to Other Agents".

## 10. Work on the same projects

Steps 1–9 give you a runnable machine. This section adds what a second person needs to work on the same projects the same way: where repos live, how GitHub and GitLab work from inside Pi, what Docker may do, and how repo memory turns on. Example files for every per-machine file involved: [examples/machine-config/](../examples/machine-config/README.md).

### 10.1 Folder layout

Clone every repo under `~/Projects/<client-or-org>/<repo>` and start Pi inside the repo:

```bash
mkdir -p ~/Projects/your-org
git clone git@github.com:your-org/some-repo.git ~/Projects/your-org/some-repo
cd ~/Projects/your-org/some-repo
pi
```

Why: the sandbox profile grants bash read of all of `~/Projects` on macOS, and a lead's `sandbox_grant` write grant accepts only a git checkout under `~/Projects`. A repo somewhere else needs a standing read grant in `~/.config/nono/pi-local.json` (step 6.5) and can never get a write grant.

Start Pi inside a repo, never in `~`, `/`, `~/.pi`, `~/.config` or `~/Library` — a session started there gets `no project access`: temp folders work, the project does not (the shell function in step 9 refuses `$HOME` for the same reason).

Folders agents must read that sit outside `~/Projects`: one `read` grant each in `~/.config/nono/pi-local.json` (example: `examples/machine-config/nono/pi-local.json`).

Check: `/sandbox` in Pi shows the project access. Every denial carries the hint `nono why --self --path <path> --op read`. A worker that hits a block stops with `NEEDS_LEAD: <path> read`; the lead grants itself the path with `sandbox_grant` and runs the command.

### 10.2 GitHub from Pi

Log in once, in a normal terminal (step 1):

```bash
gh auth login
```

Pi's sandbox reaches the token only inside the `gh` command sandbox, so the login stays a human step.

**Remotes: SSH only.** A push to an `https://` remote has no credentials in the sandbox and stays a human step (`gh auth git-credential` is refused); fetch works over both. Give each GitHub account its own key and `Host` block in `~/.ssh/config` — example: [examples/machine-config/ssh/config.snippet](../examples/machine-config/ssh/config.snippet). ssh-guard accepts a host alias whose `ssh -G` hostname is `github.com` or a host listed under `sshHosts` (10.2.1); the `IdentityFile` the config picks decides the account. `ssh-add` each key and keep its `.pub` as a regular file directly in `~/.ssh` (no subfolder, no symlink), or the per-host key is never offered.

**Writes: the allowlist.** `~/.config/nono/pi-git-write.json` lists the repos agents may push to (example: `examples/machine-config/nono/pi-git-write.json`). Missing or invalid: no writes anywhere; reads and fetch keep working. Create the file before you start Pi, or restart Pi afterwards — nono drops a missing path from the grant.

**One gh account per GitHub owner.** A second account maps in the same file: `"ghConfig": {"your-org": "/Users/<you>/Projects/your-org/.gh"}` — the folder must be named `.gh` and sit at that owner's project root. Log it in once, in a normal terminal, with the token in the folder (the gh sandbox cannot reach the macOS Keychain):

```bash
GH_CONFIG_DIR="$HOME/Projects/your-org/.gh" gh auth login --hostname github.com --git-protocol ssh --skip-ssh-key --web --insecure-storage
```

Run this login with every Pi session closed, or restart them afterwards: Pi hides a `.gh` folder from session bash only at session start, and `~/Projects` is readable to bash.

**What agents may do:** read any repo (`gh` reads, `git fetch` over ssh), and push plus PR, issue, release, run and workflow writes only on the allowlisted repos. Everything else — repo create or delete, secrets, org, gist, auth, `gh api` writes outside listed repos — is refused with `gh refused: <reason>` or `ssh refused: <reason>` and exit 126. Full command lists: [gates-and-guards.md](reference/gates-and-guards.md) (GitHub section).

Check: `/sandbox` shows `write allowlist: <n> repos` in its `Git guards:` line. Live check of both guards, in a normal terminal (nono cannot start inside Pi):

```bash
bash scripts/git-guards-e2e.sh
```

### 10.2.1 Other git hosts over SSH (Forgejo, Gitea)

ssh-guard refuses every host but GitHub unless `~/.config/nono/pi-git-write.json` lists it under `sshHosts`, keyed by its `ssh -G` hostname (lower case, no port):

```json
{
  "write": ["your-github-user/pi-coding-agent"],
  "sshHosts": { "git.example.com": ["alice/some-repo"] }
}
```

- A listed host allows fetch from any repo there and push only to the repos in its list (`[]`: fetch only). Entries are exact `owner/repo`; there are no wildcards.
- The cost of listing a host: an agent can read every repo your key can read there, private ones included. List only hosts where that is acceptable.
- Paths have exactly two parts. GitLab subgroups (`group/sub/repo`) and one-part names do not work, and listing one makes the whole file invalid, which also stops GitHub pushes.
- The login must be the user `git`: `git@<host>` in the remote URL or `User git` in the ssh config. Any other user (`root@<host>`, your own account) is refused, because your key may open a shell account on the same machine.
- A port in the remote URL must equal the `Port` of the host's ssh config block; set the port there and leave it out of the URL.
- The remote URL names the repo in lower case as `owner/repo` or `owner/repo.git` (a leading `/`, as `ssh://` URLs send it, is fine). `Alice/Repo` or a trailing slash is refused, so the path the server gets is the path the guard checked.
- `github.com` and `ssh.github.com` are not allowed as keys: GitHub runs through `write` only. Do not list GitHub IP addresses or GitHub Enterprise hosts either.
- `sshHosts` is for forges (Forgejo, Gitea) that treat `alice/repo`, `alice/repo.git`, `/alice/repo` and `/alice/repo.git` as one repo: the guard accepts those four spellings. Do not list a plain OpenSSH server with `git-shell`, where those are different directories.
- Each hostname may appear once; a second key that differs only in case makes the file invalid.
- Give the host its own `Host` block in `~/.ssh/config` (`HostName`, `User git`, `Port`, `IdentityFile`), then run `ssh -T <alias>` once in a normal terminal so `~/.ssh/known_hosts` holds its key; the sandbox only reads that file.
- Missing or invalid file: every host but GitHub is refused, fetch included. A bad `sshHosts` entry makes the whole file invalid: no pushes anywhere.
- PRs and issues on such hosts stay human steps: gh-guard covers GitHub only. On Linux there is no ssh-guard, so this key has no effect there.

Check: `/sandbox` shows `ssh hosts: <host> (<n> repos)` in its `Git guards:` line.

### 10.3 GitLab (read-only)

glab from inside Pi is read-only on macOS: `mr view|list|diff` and `api` as GET, nothing else. The one-time login with a `read_api` token is step 1 (`GLAB_CONFIG_DIR=~/.config/glab-cli glab auth login --insecure-storage --hostname <host> --stdin < tokenfile`); restart Pi afterwards so the sandbox grants the new folder. Details: [gates-and-guards.md](reference/gates-and-guards.md) (GitLab section).

### 10.4 Docker from Pi

Every `docker` call passes the docker guard. Works: `run`, `build`, `compose`, `-e`, `-p`, `--env-file` inside the project. Refused: host binds outside the project, `--privileged`, `--cap-add`, `--device`, `--security-opt`, `--volumes-from`, host namespaces, `-H`/`--context`, direct Docker-socket connections, unknown flags, and any bind at or below the project's `.git`, `.pi` or `.claude` folder. A refusal prints `docker refused: <reason>` and exits 126. `docker login` and pulls from a private registry are human steps in a normal terminal (the guard answers `NEEDS_HUMAN`; credential helpers do not run in the sandbox). Details: [gates-and-guards.md](reference/gates-and-guards.md) (Docker section).

### 10.5 Repo memory

Hindsight needs the machine setup first: the config from step 6.7 and the server and runtime from step 8. Then opt each repo in — `piSettings.json` with `{ "useMemory": true }` at the repo's top folder (example: `examples/machine-config/repo/piSettings.json`). Memory is decided when Pi starts, so start Pi inside the repo. A repo you clone can carry the file and switch memory on for itself — check `piSettings.json` in repos you clone. Details: [hindsight.md](reference/hindsight.md).

### 10.6 Personal overlay

A personal overlay is a small private git repo that holds the skills and agents only you use — a private skill you do not want in the public repo, an agent with your own wording. Pi loads it in place as a local package: nothing is copied into the public repo or into `~/.pi/agent`, and a push (`npm run pi:sync-global`) never touches it. Only your machine links it, so no colleague sees it. Skeleton to copy: [examples/personal-overlay/](../examples/personal-overlay/README.md).

Layout:

```text
~/Projects/my-overlay/
  package.json              the pi manifest: `pi.skills` must name `./.pi/skills`
  .gitignore                keeps node_modules and .DS_Store out of git
  leak-terms.txt            your leak-guard term list (yours only; see below)
  .pi/
    skills/<name>/SKILL.md  one folder per skill
    agents/<name>.md        one file per agent
```

A `SKILL.md` needs a `---` frontmatter block with `name` (the folder's name) and `description` (one or two sentences on when the skill applies — the model picks skills from that description alone). An agent file takes pi's agent frontmatter — `description`, `tools`, `prompt_mode`, `model`, ... — documented in [configuration.md](reference/configuration.md).

`package.json` (a complete manifest: `name` and `version` make it a valid npm package, and the `pi` object names the folders — for skills only `./.pi/skills` loads):

```json
{
  "name": "my-overlay",
  "version": "0.1.0",
  "private": true,
  "pi": { "skills": ["./.pi/skills"], "subagents": ["./.pi/agents"] }
}
```

`pi.skills` must name `./.pi/skills` exactly, and the folder must be a real folder, not a symlink: a linked package adds exactly one skill root, `<package>/.pi/skills`. Other skill entries and a top-level `skills/` folder are ignored — the sandbox write denies cover a package's `.pi/skills` and `.pi/skill-audit` and nothing else in it, so any other folder would be a trust root the model can rewrite. `pi.subagents` loads the agents folder as before.

Start it from the skeleton — the example ships a sample skill (`example-skill`) and agent (`example-agent`) to rename or replace, and `leak-terms.example.txt` to copy. Run the copy from the root of your `pi-coding-agent` clone; `~/Projects/my-overlay` must not exist yet (`cp -r` into an existing folder nests the copy inside it):

```bash
cp -r examples/personal-overlay ~/Projects/my-overlay
cd ~/Projects/my-overlay
cp leak-terms.example.txt leak-terms.txt
git init
git add -A
git commit -m "overlay: first skills and agents"
```

Push it to a **private** remote only if you want a backup; a public remote would publish everything in it.

Where it may live: a folder you own that is not agent-writable ground — never inside a temp folder or `~/.pi-sandbox`. The skill-audit gate refuses such a link: a folder the session can write could have its skill files swapped after the gate verifies them. A normal choice is `~/Projects/my-overlay`. One limit on where you start pi: a linked package strictly below the session's working directory adds no root, so a session in a parent folder of the overlay (`~/Projects` above it) sees none of its skills — kept as defense in depth: on macOS, exact-path Seatbelt write denies on the package and each of its folders down from the session cwd stop that rename-and-replace (Linux/Landlock has no such rule, unverified). A session inside the overlay, in a sibling project, or anywhere unrelated sees them.

Link it from a normal terminal (the command writes the entry into `~/.pi/agent/settings.json`, which Pi's sandbox cannot write). Use the real binary when your shell has a `pi` shim (step 2):

```bash
~/.local/bin/pi install /Users/<you>/Projects/my-overlay
```

*unverified: the vendored Pi docs show local package installs as relative paths (`pi install ./local-package`); the absolute-path spelling follows the forms the skill-audit gate accepts.*

Check: `~/.local/bin/pi list` shows the overlay among the configured packages.

Only the global settings file links an overlay. A `packages` entry in a project's `.pi/settings.json` adds nothing — a folder the agent can write must never become a trust root. Restart pi after linking or unlinking.

Audit: pi hides every skill a human has not approved. Start pi **inside the overlay folder** and run `/skill-import --reaudit <name>` once per skill — `<name>` is the skill folder's name, and the `name:` in its `SKILL.md` frontmatter must carry the same string; a folder whose frontmatter disagrees is refused — or `/skill-import --audit-all` for all of them; the approval lands in `~/.pi/agent/skill-audit/linked/<sha256-of-the-overlay's-real-path>.json` — the agent dir, not the overlay — and the skill then loads from every project. That in-place audit needs no `skill-import.json` entry (step 6.4) and no `.pi/skill-library` folder. From any other folder a re-audit of an overlay skill is refused and the message names the overlay folder; `--audit-all` elsewhere skips the overlay's skills. Any edit to a skill folder un-trusts it until you re-audit.

A skill's `pi-permissions.json` grants stay off while the session runs inside the overlay folder: bash there could swap the package, so the refusal says to start pi in another folder, and a re-audit does not help. From other projects the grants work as usual.

Unlink:

```bash
~/.local/bin/pi remove /Users/<you>/Projects/my-overlay
```

The overlay's skills and agents disappear; nothing else changes.

Leak guard: with `PI_PERSONAL_TERMS` pointing at your term list, `npm test` in the public repo fails when a tracked file's name or content contains one of the terms (case-insensitive; one term per line, `#` starts a comment; a name hit reports `path: term`, a content hit reports file and line). Add the export to your shell profile:

```bash
export PI_PERSONAL_TERMS=~/Projects/my-overlay/leak-terms.txt
```

Without the variable the test is skipped.

**Never put keys or tokens in the overlay.** It is a repo you push to a remote; secrets live in `~/.pi/agent/models.json` (step 6.1) or the keychain.

Check: start pi in a project that is not a parent folder of the overlay; the session lists the overlay's skills with the others. A parent folder lists none of them.

### 10.7 Your own defaults

What survives a push in `~/.pi/agent/settings.json`: the values of `defaultProvider`, `defaultModel`, `enabledModels` and `theme` when the global file already has the key (the repo value is the first-install default); every `packages` entry only your file names — the overlay above, for example; and `lastChangelogVersion`. Every other shared key: the repo wins. Details: [sync-pi-config.md](../../scripts/sync-pi-config.md).

Your own roles: `~/.config/pi/model-roles.local.json` (env override `PI_MODEL_ROLES_LOCAL`), merged per role over the shared `~/.pi/agent/model-roles.json`, local wins. Copy the example and set your roles — a local role needs no `description` (the shared file requires one), and `writer` is a local-only role: it lives in the local file, not the shared file. Anything wrong with the file (a symlink, a group- or other-writable mode, a different owner, invalid JSON) fails closed: no role resolves and `Agent` spawns are refused:

```bash
mkdir -p ~/.config/pi
cp -n examples/machine-config/pi/model-roles.local.json ~/.config/pi/model-roles.local.json
chmod 600 ~/.config/pi/model-roles.local.json
```

A role the shared file defines still needs a `claude-bridge/` id in its chain when your file replaces it; a role only your file defines does not. A missing file changes nothing. A role may also name its own prompt file with `systemPrompt` (an absolute or `~/` path to a `.md` file); its agents then run with that prompt alone plus a fixed safety block, not `SYSTEM.md`, `AGENTS.md` or `SUBAGENT.md`, and a missing or unsafe file refuses only that role's spawns and boots. Linux note: the sandbox profile grants read of the local roles file on macOS only; on Linux add `$HOME/.config/pi/model-roles.local.json` under `read_file` in `~/.config/nono/pi-local.json` (step 6.5). *Unverified: whether that read path suffices under Landlock on Linux — check with `nono why --self --path ~/.config/pi/model-roles.local.json --op read`.* Check: `~/.pi/agent/bin/model-role -- <role>` prints the merged model; `~/.pi/agent/bin/model-role -- --describe` lists every role with its levels and alternatives; an unknown role name exits 2 with the available roles.

Personal read paths: the shared sandbox profile grants no personal folder. Grant your own in `~/.config/nono/pi-local.json` (step 6.5).

Your own MCP servers: add them to `~/.pi/agent/mcp.json` — for example your own `atlassian` entry (step 6.8). A push keeps a server only that file names, and your entry wins on a name clash.

## 11. First session

Start in a project directory, never `$HOME` (the shell function above refuses it, and Pi's bash loses project access from `$HOME`):

```bash
cd ~/Projects/<some-project>
pi
```

Expected:

- Pi starts with no extension load errors.
- On first start in a project, Pi asks whether to trust the project's local config (pi-core behavior; see <https://pi.dev/docs/latest>). Answer yes for repos you own.
- The skills (`create-spec`, `grill-me`, `code-review`, ...) are listed.
- `/model` lists your provider's models.
- `/sandbox` shows the nono profile.

Developing this repo's stack itself: `npm run agent` or `npm run dev` (file watch) run the local bootstrap `src/main.ts`. Both pre-hooks start the Headroom **and** Hindsight containers first. `npm run agent:private` additionally starts Presidio and turns redaction on.

If the repo code graph does not exist yet (`graphify-out/graph.json` is not committed), build it once and install the commit hook that keeps it fresh:

```bash
graphify update .
graphify hook install
```

## 12. The audited-skill gate on day one

Only skills with an entry in `.pi/skill-audit/ledger.json` — same name, whole-folder hash, verdict PASS or REVIEW — reach the model. The ledger ships with the repo, so skills work right after clone. There is no bypass flag; a missing or corrupt ledger blocks every skill. The one exception is by path: a skill whose real path lies under `~/.mate/companions/` (Mate's companion clones) stays usable with a warning that names it, and gets no tool grants. The path sits outside every ledger root, so `/skill-import` cannot clear the warning. A symlink inside that folder that points elsewhere is still blocked.

- **You edited a skill** (`.pi/skills/` or `.pi/skill-library/`): the gate blocks it until you re-audit it with `/skill-import --reaudit <name>`. After a push, `~/.pi/agent/skills/<name>` holds a byte-identical copy of the project skill; `--reaudit` treats it as the same skill (one audit, one dialog, one ledger entry) and still refuses when the copies differ in bytes.
- **A skill with a `pi-permissions.json`**: the re-audit shows a second dialog listing its outside-sandbox commands. "Approve permissions" lets them run without a dialog while the skill is loaded; "Skip permissions" keeps the skill with dialogs as before. Example and rules: `examples/skill-permissions/README.md`.
- **A skill from another repo or vendor**: bring it in with `/skill-import <path>` — read-only audit, a dialog you approve, then a ledger entry. That is the only install path.
- **Right after clone**, a skill can still fail with `hash mismatch … run /skill-import`: the committed ledger is older than the committed skill folder. This happens whenever a commit edits a skill without a new ledger entry (PR #44 edited `cmux-orchestration`, `graphify`, `handsoff`, `hill-climb` and `sandboxed-bash`); run `/skill-import --reaudit <name>` for each, or `/skill-import --audit-all` from inside this repo.

Details: [gates-and-guards.md](reference/gates-and-guards.md) (Skill audit gate).

## 13. Final verify checklist

```bash
cd ~/Projects/pi-coding-agent
npm run gate
```

Then in a project directory (not `$HOME`), start `pi` and check:

- `pi` starts with no extension load errors.
- `/sandbox` shows the nono profile and the session's state (no `bash blocked`).
- `/model` lists your provider's models.
- `/skill-import` answers with a usage/path error, not a config error (step 6.4 works).
- An `Agent` call works: ask Pi to delegate a small read-only task to a subagent (steps 4 and 6.3 work).
- `/pii status` reports `on` in a session started with `pi --private` (step 8).
- The health curls of every optional stack you started succeed.

Failures: see the README troubleshooting table and [gates-and-guards.md](reference/gates-and-guards.md). Configuration reference: [configuration.md](reference/configuration.md). Command reference: [commands.md](reference/commands.md).
