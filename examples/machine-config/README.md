# Machine config examples

Anonymized templates for the per-machine files behind [docs/setup.md](../../docs/setup.md). A second person copies each file to its target path, replaces the placeholders, and works on the same projects the same way. No real data is in this folder: every name, path, host, and token is a placeholder.

- Placeholders: `<you>` (your macOS user name), `your-github-user` and `your-org` (GitHub owner names), `<host>` (gateway host), `<your-key>` (API key).
- Subfolders mirror the target paths: `pi-agent/` → `~/.pi/agent/`, `hindsight/` → `~/.hindsight/`, `nono/` → `~/.config/nono/`, `pi-delegations/` → `~/.config/pi/delegations/`, `pi/` → `~/.config/pi/`, `pi-lens/` → `~/.pi-lens/`, `ssh/` → `~/.ssh/`, `repo/` → a repo's top folder.
- Everything here is a grants-only, fail-safe file: when one is missing or invalid, the stack runs with fewer rights, never more. Guards and rules: [gates-and-guards.md](../../docs/reference/gates-and-guards.md).

## Files

| Example file | Target path | What to edit | Secret | Setup step |
| --- | --- | --- | --- | --- |
| `pi-agent/models.json` | `~/.pi/agent/models.json` | `<host>`, `<your-key>` | yes (API key) | 6.1 |
| `pi-agent/skill-import.json` | `~/.pi/agent/skill-import.json` | `<you>` | no | 6.4 |
| `pi-agent/subagents.json` | `~/.pi/agent/subagents.json` | nothing | no | 6.3 |
| `pi-agent/zentui.json` | `~/.pi/agent/zentui.json` | nothing | no | 6.10 |
| `pi-agent/themes/my-dark.json` | `~/.pi/agent/themes/my-dark.json` | nothing | no | 6.10 |
| `hindsight/coding-agent.json` | `~/.hindsight/coding-agent.json` | `apiToken` | yes (token) | 6.7 |
| `nono/pi-local.json` | `~/.config/nono/pi-local.json` | the example read grant | no | 6.5 |
| `nono/pi-git-write.json` | `~/.config/nono/pi-git-write.json` | repos, `.gh` path, `sshHosts` | no (tokens live in `.gh`) | 10 |
| `pi-delegations/example.json` | `~/.config/pi/delegations/<name>.json` (optional) | `expires`, `cwdRoots`, the commands | no | 6.11 |
| `pi-delegations/workflow-gates/factory.json` | `~/.config/pi/delegations/workflow-gates/factory.json` (optional) | `<factory dir>`, `expires` | no | — |
| `pi/model-roles.local.json` | `~/.config/pi/model-roles.local.json` (optional) | the roles you add or replace | no | — |
| `pi/agent-policy.json` | `~/.config/pi/agent-policy.json` (optional) | the project entries, `commands.expires` and `overlays` | no | 6.13 |
| `pi-lens/config.json` | `~/.pi-lens/config.json` (optional) | nothing | no | — |
| `ssh/config.snippet` | append to `~/.ssh/config` | key file names | no | 10 |
| `zshenv.snippet` | append to `~/.zshenv` | nothing | no | 6.12 |
| `repo/piSettings.json` | `<repo>/piSettings.json` | nothing | no | 10 |
| `repo/.cmux/cmux.json` | `<repo>/.cmux/cmux.json` | nothing (optional) | no | — |

## Copy commands

Run from the repo root. `cp -n` copies only when the target is missing — it never overwrites a file you already have. `chmod 600` marks the two files that hold a secret.

```bash
mkdir -p ~/.pi/agent/themes ~/.hindsight ~/.config/nono
cp -n examples/machine-config/pi-agent/models.json ~/.pi/agent/models.json
chmod 600 ~/.pi/agent/models.json
cp -n examples/machine-config/pi-agent/skill-import.json ~/.pi/agent/skill-import.json
cp -n examples/machine-config/pi-agent/subagents.json ~/.pi/agent/subagents.json
cp -n examples/machine-config/pi-agent/zentui.json ~/.pi/agent/zentui.json
cp -n examples/machine-config/pi-agent/themes/my-dark.json ~/.pi/agent/themes/my-dark.json
cp -n examples/machine-config/hindsight/coding-agent.json ~/.hindsight/coding-agent.json
chmod 600 ~/.hindsight/coding-agent.json
cp -n examples/machine-config/nono/pi-local.json ~/.config/nono/pi-local.json
cp -n examples/machine-config/nono/pi-git-write.json ~/.config/nono/pi-git-write.json
mkdir -p ~/.pi-lens
cp -n examples/machine-config/pi-lens/config.json ~/.pi-lens/config.json
```

The delegation file is optional; copy it only when you want agents to run named commands outside the sandbox without a dialog:

```bash
mkdir -p ~/.config/pi/delegations && chmod go-w ~/.config/pi/delegations
cp -n examples/machine-config/pi-delegations/example.json ~/.config/pi/delegations/worktree-prune.json
chmod 600 ~/.config/pi/delegations/worktree-prune.json
```

The workflow-gate entry is optional; copy it only when the software factory runs its gate CLI on the owner route and you want those gates to run on the host:

```bash
mkdir -p ~/.config/pi/delegations/workflow-gates && chmod go-w ~/.config/pi/delegations/workflow-gates
cp -n examples/machine-config/pi-delegations/workflow-gates/factory.json ~/.config/pi/delegations/workflow-gates/factory.json
chmod 600 ~/.config/pi/delegations/workflow-gates/factory.json
```

The local model-roles file is optional; it adds roles or replaces shared ones, per role, for you only. A local role needs no `description` (the shared file requires one); its `thinking` is one level or a list of allowed levels (first is the default), and `alternatives` are ordered `{model, thinking?}` entries — an alternative's own `thinking` pins that level or a list of them (first is the default). The example shows both shapes: `research` as an object role allowing `low` and `medium` (so `thinking: "medium"` works when the result feeds a document), and `writer` in the old bare-array form — first entry primary, the rest alternatives, each at a fixed level. It must be your own regular file without group or other write, or no role resolves:

```bash
mkdir -p ~/.config/pi
cp -n examples/machine-config/pi/model-roles.local.json ~/.config/pi/model-roles.local.json
chmod 600 ~/.config/pi/model-roles.local.json
```

The `copywriter` example role names a placeholder prompt file through the `systemPrompt` key (`~/Projects/example-overlay/.pi/agents/copywriter/SYSTEM.md`). Until that file exists, only spawns of that role are refused — the guard and the cmux boot check the file at use time, so every other role keeps working.

The agent policy file is optional; copy it only when you want standing grants — named commands outside the sandbox, pre-approved config edits inside named paths — or overlay links for named projects:

```bash
mkdir -p ~/.config/pi
cp -n examples/machine-config/pi/agent-policy.json ~/.config/pi/agent-policy.json
chmod 600 ~/.config/pi/agent-policy.json
```

Per repo, and only when you want them:

```bash
cp -n examples/machine-config/repo/piSettings.json ~/Projects/<org>/<repo>/piSettings.json
mkdir -p ~/Projects/<org>/<repo>/.cmux
cp -n examples/machine-config/repo/.cmux/cmux.json ~/Projects/<org>/<repo>/.cmux/cmux.json
```

The ssh snippet is not a file copy — append its block to `~/.ssh/config` and edit it there.

The zshenv snippet is not a file copy either — append it to `~/.zshenv`. Pi's sandbox already sets these for every sandboxed command; outside the sandbox nothing does, so your own shells and any Claude Code hooks keep reporting until you append it.

```bash
cat examples/machine-config/zshenv.snippet >> ~/.zshenv
```

## File notes

**`pi-agent/models.json`** — Replace `<host>` with the gateway base URL and `<your-key>` with its key; the shipped settings default to provider `iqRouter`, model `grunt`, so keep the provider name. z.ai needs no entry here: set `ZAI_API_KEY` in your shell (Pi's built-in provider). An OCR model must list `"image"` in `input` (the `example-ocr` entry shows it). Details: setup step 6.1.

**`pi-agent/skill-import.json`** — Replace `<you>` with your macOS user name. `/skill-import` installs skills into that repo's library; without the file it refuses to run.

**`pi-agent/subagents.json`** — Copy as is. Without `"schedulingEnabled": false`, every `Agent` call in any repo other than this one is blocked.

**`pi-agent/zentui.json`, `pi-agent/themes/my-dark.json`** — Copies of the reference UI files; nothing to edit. Without them you get the default UI — nothing breaks.

**`hindsight/coding-agent.json`** — Replace `apiToken` with a token you generate once (`openssl rand -hex 32`). Do not set `optInPaths`, `bankId`, or `bankIdTemplate` — the repo's wrapper owns those. The server and runtime install is setup step 8; the config must exist before the install.

**`nono/pi-local.json`** — Grants only: any other key, a `deny`, or invalid JSON blocks every bash call. The example grants read of one extra code folder outside `~/Projects`; remove the entry if you have none. A grant for a folder that does not exist is harmless — it matches nothing and bash keeps running. You own this file; agents never write it.

**`nono/pi-git-write.json`** — The repos agents may write to, lowercase `owner/repo`. Missing or invalid: no writes anywhere; GitHub reads and fetch keep working. `sshHosts` lists a self-hosted git server (Forgejo, Gitea) by its `ssh -G` hostname with the repos agents may push to there; remove it if you have none (setup step 10.2.1). Create it before you start Pi, or restart Pi afterwards — nono drops a missing path from the grant. `ghConfig` gives a GitHub owner its own gh login: the folder must be named `.gh` (anything else makes the file invalid) and sit at that owner's project root, like `~/Projects/your-org/.gh`. Log that account in once, in a normal terminal:

```bash
GH_CONFIG_DIR="$HOME/Projects/your-org/.gh" gh auth login --hostname github.com --git-protocol ssh --skip-ssh-key --web --insecure-storage
```

`--insecure-storage` is required: the gh sandbox cannot reach the macOS Keychain, so the token must land in the folder's `hosts.yml`. A mapped folder that does not exist grants nothing; Pi warns. Run this login with every Pi session closed, or restart them afterwards: Pi hides a `.gh` folder from session bash only at session start, and `~/Projects` is readable to bash.

**`ssh/config.snippet`** — One GitHub account per key. `Host github.com` is the default account; `github-business` is an alias for the same host with its own key. ssh-guard accepts a host alias whose `ssh -G` hostname is `github.com` or a host listed under `sshHosts`; the `IdentityFile` the config picks decides the GitHub account. Private key files are unreadable everywhere in Pi's sandbox — the SSH agent signs: `ssh-add` each key and keep its `.pub` as a regular file directly in `~/.ssh` (no subfolder, no symlink), or the per-host key is never offered.

**`zshenv.snippet`** — The telemetry off-switches for the tool stack. Append it, do not copy it over an existing `~/.zshenv`. Pi's sandbox sets every one of these for sandboxed commands; outside the sandbox nothing does, so your own shells and Claude Code hooks run outside Pi keep reporting. Every name is the vendor's documented switch, so unsetting one turns that tool's reporting back on. Setup step 6.12 also lists the `launchctl setenv` lines for apps started from the Dock.

**`repo/piSettings.json`** — Per-repo memory opt-in; only the exact boolean `true` turns memory on. A repo you clone can carry this file and switch memory on for itself — check `piSettings.json` in repos you clone.

**`pi-delegations/example.json`** — One file is one delegation entry for the `run_outside_sandbox` tool. Sessions without a dialog (print mode) run a matching command outside nono; an interactive session always asks instead and never reads the file. Until you replace the `expires` placeholder with a real ISO-8601 date the file is ignored, so an unedited copy grants nothing. Keep entries narrow: prefer `exactCommands`, set a short `expires`, and limit `cwdRoots` to one checkout. Never delegate `bash`, `npm`, `npx`, `node` or `make` commands — they run files an agent can edit, which equals delegating arbitrary code. As shipped (`"subagents": false`) it covers print-mode runs only; `"subagents": true` also covers subagents and cmux workers, so set it only when you mean that. Every call is logged to `~/.config/pi/audit/run-outside-sandbox.jsonl`. Delete the file when the need ends. Rules: [gates-and-guards.md](../../docs/reference/gates-and-guards.md) ("Run outside sandbox").

**`pi/agent-policy.json`** — The agent policy file: one file only you can edit that says what agents may do on their own, per project checkout. Each project entry may add `commands` (exact commands that run outside the sandbox on the no-dialog route — agent-started sessions, subagents, sessions with no UI), `editPaths` (standing pre-approval for exact config writes inside those paths), `overlays` (the private overlay repos whose skills, agents and docs load in that checkout only; `/overlay link <path> --project` writes this key and never creates a project key) and `reachable` (`true` marks the checkout as a target for cross-repo work: a session in another repo may create and remove worktrees under its `.worktrees/` folder and boot a pi pane inside one, without a dialog). Before you mark a project reachable, start `pi` once in it and choose Trust (or run `/trust` there) — a pane in a worktree of a project Pi does not trust yet waits on Pi's trust dialog, which only you can answer. Marking reachable means you trust that repo's extension code, git settings and checkout-time filters: list only repositories you control. Replace the project keys and the `expires` placeholder with your own; until you do, the file is invalid and grants nothing. `"subagents": true` on a project extends its commands and editPaths to subagents and workers. An older file may still carry `defaults.mandate`, `github` and `allow`: they are accepted and ignored (one problems line each), so remove them. Turn it off by deleting the file. Rules: [gates-and-guards.md](../../docs/reference/gates-and-guards.md) ("Agent policy file"), setup step 6.13.

**`pi-lens/config.json`** — Copy as is. Switches off the `pi-lens` tools `project_report` and `effective_config` in every project, so their definitions leave each session's tool list. The repo's own `.pi-lens.json` does the same for this repo only.

**`pi-delegations/workflow-gates/factory.json`** — One workflow-gate delegation entry: it lets the software factory's gate CLI (`npm --prefix <factory dir> run --silent factory -- gate …`) run on the host when a workflow script attaches it as a `gate:`, with every secret-named variable removed. Every other workflow gate runs in nono or is refused. Replace `<factory dir>` (the factory checkout the owner route uses as `factoryDir` and `--prefix`) and the `expires` placeholder; until you do, the file grants nothing. Never add `npm test` or `npm run …` here: that runs agent-written code on the host. The factory checkout is agent-writable for the file tools, so a steered lead can plant code there — an accepted risk, documented in [gates-and-guards.md](../../docs/reference/gates-and-guards.md) ("Workflow gates"). Delete the file when the factory no longer runs.


**`repo/.cmux/cmux.json`** — Optional cmux preset that boots two worker panes. Copy it into a repo's `.cmux/` folder if you use cmux, and start it yourself from the cmux UI: its `npm run agent` command is not a boot line the cmux escape check accepts, so an agent that starts these panes gets a dialog (or a block without a screen). It works only in a clone of this repo (it runs `npm run agent`); in other repos replace each `command` with your own `pi` launch.

## Not shipped on purpose

| File | Why it is not here | How it appears on your machine |
| --- | --- | --- |
| `~/.pi/agent/trust.json` | Pi writes it when you answer the project trust prompt or run `/trust`; a copy would leak another person's trusted folders. | Start `pi` in a repo and answer the prompt. |
| `~/.pi/agent/auth.json` | Login state, written by Pi's own flows. | `/login` (or `pi login <provider>`). |
| `~/.config/gh` | gh CLI config with its token. | `gh auth login` in a normal terminal (setup step 1). |
| `~/.config/glab-cli` | glab CLI config with its token. | The glab login in setup step 1. |
| `~/.local/state/pi-pii-redaction/hmac.key` | The PII redaction key. | Created automatically on the first private session. |
| `~/.config/pi/audit/run-outside-sandbox.jsonl` | Append-only log of every `run_outside_sandbox` call, with command text and verdict. | Created by the first call; you rotate it by hand. |
| `~/.config/pi/audit/git-worktree.jsonl` | Append-only log of every `git_worktree` call that names a `repo` (cross-repo worktree create/remove), with decision and paths. | Created by the first such call; you rotate it by hand. |
| `~/.config/pi-mcp-gateway/token` | The MCP gateway bearer token. | `scripts/mcp-gateways-install.sh` creates it (setup step 6.8). |

## Check

```bash
jq . examples/machine-config/pi-agent/models.json   # parses; repeat for every .json
ssh -G github-business | grep -i '^hostname'        # prints: hostname github.com
```

Then follow setup step 10 and the final verify checklist ([docs/setup.md](../../docs/setup.md)).
