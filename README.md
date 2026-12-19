# PI Coding Agent Parity Stack

Git-tracked config and runtime for the global PI runtime (`~/.pi/agent`). It adds:

- Claude Code-style subagents (`@tintinweb/pi-subagents`)
- Shared skills, agent roles, and an on-demand skill library
- `/overlay`: link a personal overlay — a private repo of skills, agents and docs — for one project or globally
- Quality-gate, boundary, and sandbox-guard extensions
- Reversible PII redaction for every model request
- A spec-gated coding workflow (see [Workflow and Guards](#workflow-and-guards))
- A local bootstrap (`src/`) for developing the stack itself

Daily use: you run the global `pi` command. This repo is the source of truth for what `pi` loads — after `npm run pi:sync-global` pushes it there.

## Quick Start

New machine? Follow [`docs/setup.md`](docs/setup.md) top to bottom: prerequisites, install, per-machine files, first session, and a final verify checklist.

```bash
git clone https://github.com/SaschaMet/pi-coding-agent.git
cd pi-coding-agent
```

## Documentation Map

| Doc | What it covers |
| --- | --- |
| [`docs/setup.md`](docs/setup.md) | Ordered install guide for a fresh machine |
| [`examples/machine-config/README.md`](examples/machine-config/README.md) | Anonymized example configs for the per-machine files (setup steps 6 and 10) |
| [`docs/Architecture.md`](docs/Architecture.md) | Stack architecture: components, data flow, decisions |
| [`docs/reference/configuration.md`](docs/reference/configuration.md) | Every config file, setting, and environment variable |
| [`docs/reference/commands.md`](docs/reference/commands.md) | Commands, tools, and npm scripts |
| [`docs/reference/gates-and-guards.md`](docs/reference/gates-and-guards.md) | Every gate and guard: what it blocks and how to unblock it |
| [`docs/reference/pii-redaction.md`](docs/reference/pii-redaction.md) | Reversible PII redaction: behavior, failure modes, gaps |
| [`docs/reference/hindsight.md`](docs/reference/hindsight.md) | Memory server: setup, banks, housekeeping, rollback |
| [`docs/reference/mcp-gateways.md`](docs/reference/mcp-gateways.md) | Shared Docker MCP gateways and the disabled playwright server |
| [`docs/reference/ui-customization.md`](docs/reference/ui-customization.md) | Footer, theme, and package patches for the UI |
| [`docs/reference/server-procedures.md`](docs/reference/server-procedures.md) | Linux server: nono install, sync, dot-env relocation |
| [`docs/reference/security-guard-repo-setup.md`](docs/reference/security-guard-repo-setup.md) | Machine-wide security guard: install check, repo hooks, blocked bypasses |
| [`docs/reference/security-guard-history.md`](docs/reference/security-guard-history.md) | Security guard decisions and verification evidence |
| [`docs/reference/tool-upgrades.md`](docs/reference/tool-upgrades.md) | Upgrading graphify, the Headroom proxy, and Presidio |
| [`docs/reference/plannotator.md`](docs/reference/plannotator.md) | Plannotator: local browser review for plans, diffs, and documents |
| [`docs/reference/worktree-gc.md`](docs/reference/worktree-gc.md) | Stale-worktree cleanup and its launchd job |
| [`docs/reference/wt-deps.md`](docs/reference/wt-deps.md) | Worktree dependency reuse across checkouts |
| [`docs/reference/cmux-sidebar.md`](docs/reference/cmux-sidebar.md) | cmux sidebar pills and tab naming (cmux 0.65.2) |
| [`docs/reference/implementation-workflow.md`](docs/reference/implementation-workflow.md) | Editing checklist for agent sessions |
| [`docs/reference/startup-perf.md`](docs/reference/startup-perf.md) | Current weights (`npm run weigh`) and startup performance notes |
| [`.pi/docs/debug-extension-guide.md`](.pi/docs/debug-extension-guide.md) | The `/debug`, `/fix-attempt`, `/trace` workflow |
| [`.pi/docs/impact-map.md`](.pi/docs/impact-map.md) | The impact map file that Coding-workflow step 0 (Clarify) writes and opens |
| [`scripts/sync-pi-config.md`](scripts/sync-pi-config.md) | Sync usage, exclusions, and the security-guard install commands |
| [`Headroom-Readme.md`](Headroom-Readme.md) | How the noheadroom/Headroom compression stack works |
| [`noheadroom.README.md`](noheadroom.README.md) | Five known Headroom failure modes and their fixes |

## Workflow and Guards

Pi here enforces a spec-gated workflow. Read `.pi/SYSTEM.md` and `AGENTS.md` for the full rules.

- Every code change needs an approved spec file first (`$create-spec`, then `$grill-me`).
- Write tests first (`tdd` skill).
- After each run, `gates.ts` checks the final message: does it name every changed file, and does it claim "tests pass" only if a test ran? On a violation it warns the human. It never blocks completion. Toggle with `/gates on|off`.
- `read-boundary-guard.ts` asks for approval when a path is outside the current directory. Without a UI, it blocks the path. Standing read reach comes from the human-owned `~/.config/nono/pi-local.json`; a `.pi/trust.json` in a project is ignored. The same extension also arms itself when a spec or plan is written, then limits writes to the spec's `Modify` list; in a new session, run `/scope <path-to-spec>`. `/scope off` disarms.
- `config-write-guard.ts` asks before any write to protected config (`.pi/extensions/`, `settings.json`, `models.json`, `model-roles.json`, …). Without a human dialog or a matching human-owned delegation file (`~/.config/pi/delegations/*.json`, whose `editPaths` pre-approve exact hits), subagents and print mode are blocked with `NEEDS_HUMAN`.
- `--no-sandbox` is the single switch: honoured only in a human session, with one confirming question at startup. After your yes, the sandbox is off and every guard stands down for the top-level session, except the skill-audit gate. Subagents and agent-started sessions stay sandboxed and guarded; any other answer keeps everything on. There is no mid-session switch. Agents that need a command outside the sandbox go through `run_outside_sandbox`: a human session gets a dialog, an agent-started session gets a human-owned delegation file or an approval from the first agent (`approve_outside`, logged). See "Run outside sandbox" in [the reference](docs/reference/gates-and-guards.md).
- Landing a pull request in a human session goes through `land_pr`: one dialog shows the merge, fast-forward, sync and cleanup, then runs them. Agent sessions are refused. See "Landing a pull request" in [the reference](docs/reference/gates-and-guards.md).
- `git_worktree` creates and removes worktrees in a second repository without a dialog when the human marked it `"reachable": true` in `~/.config/pi/agent-policy.json`; every such call is audited to `~/.config/pi/audit/git-worktree.jsonl`, and a `cmux_orchestrate` boot may start a pi pane inside such a worktree. See "Git worktrees" in [the reference](docs/reference/gates-and-guards.md).
- Files under `~/.pi` are read-only for the agent.
- Only skills with an entry in the audit ledger reach the model. New and edited skills go through `/skill-import` (`--reaudit <name>` after an edit).

The guards and gates only act from the global copy in `~/.pi/agent/extensions/`. Run `npm run pi:sync-global` after every change, or they are not active.

Pi's bash runs inside the nono sandbox: `.env*` files, `~/.ssh`, and Pi's login files are unreadable there, and Docker only runs through `docker-guard`. On macOS, `glab` (GitLab) runs read-only through `glab-guard` — `mr view|list|diff`, `api` as GET. The file tools are covered by `security-guard`. On the Linux server, dot-env files must live under `~/.secrets/env/` (`scripts/server-env-relocate.sh`). Setup and human procedures: [`docs/reference/server-procedures.md`](docs/reference/server-procedures.md). Still keep secrets out of files the agent can read.

These are intended. Do not work around them. Full rules, decision order, and how to unblock: [`docs/reference/gates-and-guards.md`](docs/reference/gates-and-guards.md).

## Commands

| Script | What it does |
| --- | --- |
| `npm run agent` | Run the local bootstrap (`src/main.ts`). The pre-hook starts the Headroom **and** Hindsight containers first. |
| `npm run dev` | Same, with file watch (pre-hooks run too). |
| `npm run agent:private` | Start Headroom and Presidio, then the bootstrap with `--private` (PII redaction on). |
| `npm run smoke` | Extension and resource discovery check. |
| `npm run weigh` | Prints the weights of this setup: fixed context (registered and sent tools), settled-startup median, guard-code and test lines. Run in a normal terminal; Pi cannot start inside the sandbox. |
| `npm run gate` | Quality gate in one run: typecheck, test, smoke — all run, each exit code printed, non-zero if any failed. `-- --expect-drift` forwards to smoke. |
| `npm run typecheck` / `npm test` / `npm run test:coverage` | Quality gate: `tsc --noEmit`, vitest, coverage. |
| `npm run pi:sync-global` / `pi:pull-global` | Push this repo's `.pi/` to `~/.pi/agent`, or pull it back. Both mirror and delete. |
| `npm run headroom:up/down` | Start or stop the Headroom container. |
| `npm run presidio:up/down` | Start or stop the PII analyzer container. |
| `npm run hindsight:up/down` | Start or stop the Hindsight memory server on `127.0.0.1:8888`. |
| `npm run worktree:gc` | Dry run of the daily stale-worktree cleanup. See [`docs/reference/worktree-gc.md`](docs/reference/worktree-gc.md). |
| `npm run pi:package-patches -- check` | Check the local patches on installed packages. |

Bootstrap flags: `--private`, `--new-session`, `--model <provider>/<model>[:<level>]`, `--provider`. Both sync commands honor `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Full command reference: [`docs/reference/commands.md`](docs/reference/commands.md).

In pi, `/overlay list` shows the overlays linked for this project and globally and what each one loads; `/overlay link <path> --project` links one for this checkout (human sessions only — a worker, a subagent or a session with no UI is refused and prints the command to run).

## Keeping Config in Sync

The repo `.pi/` is the source of truth. Edit there, then push:

```bash
npm run pi:sync-global
```

If you changed files directly in `~/.pi/agent`, pull first so you do not lose them:

```bash
npm run pi:pull-global
```

Push and pull mirror files: they delete files that exist only on the target side. A push never copies, overwrites, or deletes the global `install/` and `bin/pi`; a pull never imports them into the repo, and a repo-side twin (`.pi/install/...`, `.pi/bin/pi`) is deleted like any other target-only file. The `crashes.json` crash log is never mirrored in either direction. Dry-run first (`--dry-run`) and review the `Would delete` list; a push with pending deletes stops until `--allow-delete`. Read [`scripts/sync-pi-config.md`](scripts/sync-pi-config.md) before you use either. A push keeps what is yours: the global values of `defaultProvider`, `defaultModel`, `enabledModels` and `theme` (the repo values are first-install defaults), and `packages` entries only the global file names — for example a linked personal overlay.

## Syncing Skills to Other Agents

Optional. Pi skills live in `~/.pi/agent/skills/`. `pisync` links them into the skill folders of other agents (Claude Code, Codex, Copilot), so every tool uses one skill set.

`pisync` does this:

1. Runs `npm run pi:sync-global`.
2. Links each Pi skill into every target folder.
3. Removes dangling links when a Pi skill is deleted.
4. Runs `graphify install --platform pi` (needs `graphify`).

Warning: if a target folder already has a real (non-link) folder with the same skill name, the helper runs `rm -rf` on it before it links. Back up such folders first.

Remove the target lines for agents you do not use.

```zsh
_pisync_link_skills() {
  local pi_skills="$1"
  local dest_skills="$2"

  mkdir -p "$dest_skills"

  for skill_dir in "$pi_skills"/*/; do
    local skill_name="${skill_dir%/}"
    skill_name="${skill_name##*/}"
    local target="$dest_skills/$skill_name"

    if [[ -L "$target" && "$(readlink "$target")" == "$pi_skills/$skill_name" ]]; then
      continue
    fi

    if [[ -d "$target" && ! -L "$target" ]]; then
      rm -rf "$target"
    fi

    ln -sfn "$pi_skills/$skill_name" "$target"
    echo "pisync: linked skill '$skill_name' -> $dest_skills"
  done

  while IFS= read -r target; do
    if [[ "$(readlink "$target")" == "$pi_skills/"* && ! -e "$target" ]]; then
      rm "$target"
      echo "pisync: removed stale skill '${target##*/}' from $dest_skills"
    fi
  done < <(find "$dest_skills" -maxdepth 1 -type l)
}

pisync() {
  (cd "$PI_CODER_REPO" && npm run pi:sync-global)

  local pi_skills="$HOME/.pi/agent/skills"

  if [[ ! -d "$pi_skills" ]]; then
    echo "pisync: no skills directory found at $pi_skills, skipping skill links"
    return
  fi

  _pisync_link_skills "$pi_skills" "$HOME/.claude/skills"   # Claude Code
  _pisync_link_skills "$pi_skills" "$HOME/.codex/skills"    # OpenAI Codex
  _pisync_link_skills "$pi_skills" "$HOME/.copilot/skills"  # GitHub Copilot

  graphify install --platform pi
}
```

| Scenario | Result |
| --- | --- |
| Skill added to `~/.pi/agent/skills/` | Link created in all targets |
| Skill already linked | No-op |
| Skill deleted from `~/.pi/agent/skills/` | Dangling link removed from all targets |
| Skill exists only in a target | Untouched, unless it has the same name as a Pi skill |

## Runtime Layout

- [`src/main.ts`](src/main.ts): local bootstrap (`createAgentSession` + `InteractiveMode`)
- `.pi/settings.json`: Pi settings and the package list (11 npm + the local `pii-redaction.ts`)
- `.pi/SYSTEM.md`: durable agent rules
- `.pi/extensions/`: quality gates, guards, tools
- `.pi/extensions/ocr-on-read.ts`: a text-only session that reads an image gets its text from the `ocr` role's model automatically. The image leaves the machine for the `ocr` role's model provider.
- `.pi/local-packages/`: extensions loaded as `globalPackages` entries (synced into the global `packages` list), so they run before npm packages
- `.pi/agents/`: subagent role definitions
- `.pi/skills/`: project-local skills
- `.pi/skill-library/`: on-demand skills, loaded only when named
- `scripts/`: sync, smoke check, container helpers
- `presidio/`, `presidio-compose.yml`: PII analyzer image (en + de)
- `docs/`: architecture and reference docs

## Role Catalog

- `generic-readonly`: read-only subagent for research, planning, summaries
- `generic-worker`: mutating subagent for implementation and file edits
- `research`: read-only research subagent; model and thinking come from the research role in the roles file
- `review`: review subagent with fresh context; model and thinking come from the review role in the roles file
- `implementation`: mutating subagent for planned implementation; model and thinking come from the implementation role in the roles file
- `adversarial`: read-only code-quality critic for the Attack step and diff reviews; model and thinking come from the adversarial role in the roles file
- `clarify`: read-only judge for Coding-workflow step 0 (Clarify): returns a draft impact map with one question or a one-line task as JSON; runs on the clarify role's own prompt file (`.pi/agents/role-prompts/clarify.md`); `/clarify [request]` runs it by hand. Step 0 then walks the map and opens it as `.pi/docs/impact-map.md` defines

## Delegation

- Normal inspection and edits stay in the current session.
- Use `Agent` from `@tintinweb/pi-subagents` only when you ask for delegation.
- Pass the role as `subagent_type` (`research`, `review`, `implementation`, `adversarial`, `clarify`): the model-roles guard fills that role's `model` and `thinking`. A named `model` must be one of that role's options, a named `thinking` one that option allows. Use `~/.pi/agent/bin/model-role -- <role>` (also `--fallback <n>` for alternative n, `--chain`, `--thinking <level>`, `--json`, `--describe`) for other agent types, cmux workers, and picking an alternative; for other types the guard checks the merged roles file (`.pi/model-roles.json` plus your optional `~/.config/pi/model-roles.local.json`) and the thinking levels the file allows for that model. A role may also name its own prompt file with `systemPrompt`; its agents then run with that prompt alone plus a fixed safety block, and the tool guards and sandbox stay on.
- Get background results with `get_subagent_result`. Redirect a running agent with `steer_subagent`.
- Custom agents must live in `.pi/agents/`, `$PI_CODING_AGENT_DIR/agents/`, or a linked personal overlay's agents folder.

## Troubleshooting

- `pi: command not found`: redo the install (see [`docs/setup.md`](docs/setup.md) step 2). Check that the npm global bin folder is in `PATH`.
- `bash blocked: nono unavailable`: the sandbox engine is missing or older than 0.82.0. `brew install nono`, then `/sandbox` in Pi to confirm.
- No model or provider error: check `~/.pi/agent/models.json` and that `defaultProvider` matches a provider name in it.
- Skills or extensions missing: run `npm run pi:sync-global`, then `npm run smoke`.
- A skill is blocked with `hash mismatch … run /skill-import`: its folder changed after the audit. Run `/skill-import --reaudit <name>`.
- Subagents not running: check that `@tintinweb/pi-subagents` is installed and `~/.pi/agent/subagents.json` has `"schedulingEnabled": false` (see [`docs/setup.md`](docs/setup.md) step 6).
- No Headroom warning shown but no compression: run `curl -fsS http://127.0.0.1:8788/health`, then `npm run headroom:up`.
- Messages show `[pii-redaction: withheld, analyzer unavailable]`: run `npm run presidio:up`. New text is redacted again within 30 s.
- A tool call is blocked with "Unknown PII tag": the tag came from an earlier session or a restart. Give the value again.
- "Refusing to start from $HOME": `cd` into a project directory.
- Path approval prompts: expected. Reads and writes outside the current directory need approval. In non-interactive mode they are blocked.

## Upstream Docs

- Pi: <https://pi.dev/docs/latest> and <https://github.com/earendil-works/pi>
- Package docs (after `npm install`): [Providers & Models](node_modules/@earendil-works/pi-coding-agent/docs/providers.md), [Settings](node_modules/@earendil-works/pi-coding-agent/docs/settings.md), [Skills](node_modules/@earendil-works/pi-coding-agent/docs/skills.md), [Extensions](node_modules/@earendil-works/pi-coding-agent/docs/extensions.md), [Sessions](node_modules/@earendil-works/pi-coding-agent/docs/sessions.md), [Keybindings](node_modules/@earendil-works/pi-coding-agent/docs/keybindings.md), [Terminal Setup](node_modules/@earendil-works/pi-coding-agent/docs/terminal-setup.md)
- Subagents: <https://github.com/tintinweb/pi-subagents>
- Claude bridge: <https://www.npmjs.com/package/pi-claude-bridge>
