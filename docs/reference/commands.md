# Commands, tools, and scripts

Every slash command, launch flag, npm script, and helper a human or agent runs in this stack. Setup order lives in [docs/setup.md](../setup.md); config files in [configuration.md](configuration.md); guards in [gates-and-guards.md](gates-and-guards.md).

Type `/` in Pi's editor to search the commands available in the current session — that menu is the live reference, because it shows exactly what loaded. Run `/reload` after changing any command resource.

Commands come from four sources: Pi core, this repo's extensions, installed Pi packages, and skills.

## Slash commands from Pi core

Verified against the installed Pi 1.7.0 (`pi --version`; upstream list: `node_modules/@earendil-works/pi-coding-agent/docs/slash-commands.md` after `npm install`).

| Command | What it does |
| --- | --- |
| `/settings` | Open settings |
| `/model [provider/model]` | Select a model |
| `/thinking [level]` | Set the thinking level |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication (writes `auth.json`) |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/name [name]` | Set or show the session display name |
| `/session` | Show session information and statistics |
| `/tree` | Navigate the session tree |
| `/fork` | New session from an earlier user message |
| `/clone` | Duplicate the current session |
| `/compact [instructions]` | Compact the context, optionally with custom instructions |
| `/import <path>` | Import a JSONL session |
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export the session as HTML or JSONL |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report |
| `/trust` | Save a project trust decision (writes `~/.pi/agent/trust.json`) |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable/disable, change exposure |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, context files |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Pi |

Skills appear as `/skill:<name>` when skill commands are enabled. Only ledger-audited skills load ([configuration.md](configuration.md#piskill-auditledgerjson--the-skill-trust-store)).

## Slash commands from this repo's extensions

These register only from the **global** copy in `~/.pi/agent/extensions/` — run `npm run pi:sync-global` after any change, or they are not active. Project copies disarm themselves when a global copy exists.

| Command | Source | What it does | Arguments |
| --- | --- | --- | --- |
| `/gates` | `gates.ts` | Toggle the post-turn quality gates (warn when the final message hides a change or claims unverified success) | `on` \| `off`; none reports status |
| `/scope` | `read-boundary-guard.ts` | Arm the write boundary from a spec's Scope section | `<spec-path>` \| `off`; none reports status |
| `/tools` | `tools.ts` | Interactively enable/disable registered tools | none |
| `/context` | `context-analyzer.ts` | Context-usage overview and breakdown, or scrollable lists | none, or `skills` \| `tools` \| `files` |
| `/sandbox` | `sandbox-bash.ts` | Show the bash sandbox state, the nono profile, sockets, project access, git guards | none |
| `/quota` | `provider-quota.ts` | Show each provider's cached remaining quota and reset time from the snapshot files; makes no network call | none |
| `/skill-import` | `skill-import.ts` | Stage, audit, and install a new skill; the only path into the ledger | `<path> [--target skills\|library]`, `--reaudit <name>`, `--audit-all [--only <names>]`; needs an interactive, idle session |
| `/debug` | `debug.ts` | Start a root-cause-first debugging session (interactive mode only) | none |
| `/fix-attempt` | `debug.ts` | Record a fix attempt (tracks count, warns at 3+) | none |
| `/end-debug` | `debug.ts` | Complete the debugging session and return to the original position | none |
| `/trace` | `debug.ts` | Trace a value backwards through the call chain to its origin | a value or error text; prompts if omitted |
| `/pii` | `.pi/local-packages/pii-redaction.ts` | PII redaction toggle and status (analyzer health, tag count) | `on` \| `off`; none reports status |
| `/overlay` | `overlay.ts` | Manage overlays — private pi packages holding the skills, agents and docs only you have: list the links and what each loads, link one, unlink one | `list` (the default) \| `link <path> --project\|--global`, `unlink <path> --project\|--global`; the scope flag is required |
| `/code` | `vscode.ts` | Open VS Code in the session's current directory (detached `code` CLI, falling back to `open -a` on macOS) | none |
| `/c` | `vscode.ts` | Shorthand for `/code` — same handler | none |
| `/plan` | `plan-review.ts` | Open Plannotator on the current code changes or the latest plan/spec: dispatches the session agent with a fixed prompt, then notifies | none |
| `/p` | `plan-review.ts` | Shorthand for `/plan` — same handler | none |

Debug workflow detail: [.pi/docs/debug-extension-guide.md](../../.pi/docs/debug-extension-guide.md).

Overlay detail: `list` runs in every session and writes nothing. `link` and `unlink` are **human-only** — a subagent, a cmux worker or a session with no UI is refused and gets the command or file edit to run instead. `link --project` adds one `overlays` entry under the repo's project key in the human-owned `~/.config/pi/agent-policy.json`; that key must already exist, because a link command must not create one. `link --global` validates the path, pins the overlay's config and prints `pi install <path>` instead of writing `~/.pi/agent/settings.json`: pi holds those settings in memory and rewrites the file on every settings change, so a link written from inside a session can be dropped by the next flush. Configuration and the overlay's own `overlay.json`: [configuration.md](configuration.md) ("Overlay configuration").

Skill re-audit detail: `/skill-import --reaudit <name>` re-audits an installed skill after an edit, and a byte-identical `~/.pi/agent/skills/<name>` copy (the sync mirror) counts as the same skill — one audit, one dialog, one ledger entry under the project key. Copies that differ in bytes refuse as ambiguous. `--reaudit` and `--audit-all` run only inside the library repo or one of its git worktrees.

## Slash commands from installed packages

Versions are what is installed on this machine right now; `pi update` and reinstalls change them, and only `@raquezha/noheadroom` is version-pinned (`@latest`) in `.pi/settings.json`.

| Command | Package | What it does |
| --- | --- | --- |
| `/headroom` | `@raquezha/noheadroom` 0.3.6 | Token compression control: `on` \| `off` \| `status` \| `health` \| `stats` \| `mode <normal\|quiet\|silent>` |
| `/headroom-health` | `@raquezha/noheadroom` 0.3.6 | Check the Headroom proxy health |
| `/agents` | `@tintinweb/pi-subagents` 0.26.3 | Manage agents (menu) |
| `/lens-toggle` | `pi-lens` 4.5.3 | Toggle pi-lens on/off for the session |
| `/lens-context-toggle` | `pi-lens` 4.5.3 | Toggle automatic context injection (guards stay active) |
| `/lens-widget-toggle` | `pi-lens` 4.5.3 | Show/hide the diagnostics widget |
| `/lens-tdi` | `pi-lens` 4.5.3 | Show Technical Debt Index and health trend |
| `/lens-map` | `pi-lens` 4.5.3 | Render the review graph as a self-contained HTML map |
| `/lens-health` | `pi-lens` 4.5.3 | Show pipeline crashes, slow runners, dispatch latency |
| `/lens-perf` | `pi-lens` 4.5.3 | Show slowest phases by p50/p99 |
| `/lens-tools` | `pi-lens` 4.5.3 | Show tool installation status |
| `/lens-allow-edit` | `pi-lens` 4.5.3 | Allow one edit to a file without a prior read: `/lens-allow-edit <path>` |
| `/silent` | `pi-compact-tools` 0.18.0 | Show only prompts and final answers |
| `/compact-tools` | `pi-compact-tools` 0.18.0 | Choose compact/Claude/Codex/default tool rows, or show settings |
| `/recap` | `pi-spark` 1.1.0 | Generate a short recap of the current session (model from `.pi/spark.json`) |
| `/preset` | `pi-spark` 1.1.0 | Switch model preset |
| `/codex-resets` | `pi-spark` 1.1.0 | Show OpenAI Codex credit resets |
| `/todos` | `@juicesharp/rpiv-todo` 2.16.0 | Show all todos on the current branch, grouped by status |
| `/cache-optimizer` | `pi-cache-optimizer` 2.10.10 | Configure and diagnose Pi cache behavior |
| `/zentui` | `pi-zentui` 0.35.0 | Configure Zentui (footer, editor styles) |

Packages that add tools but no commands: `@juicesharp/rpiv-ask-user-question` (the `ask_user_question` tool), `pi-insomnia`, `pi-claude-bridge` (the `claude-bridge/...` model provider). `@tintinweb/pi-subagents` adds the `Agent`, `get_subagent_result`, and `steer_subagent` tools.

## Launch flags

### `npm run agent` / `npm run dev` (the local bootstrap, `src/main.ts`)

Both pre-hooks start the Headroom and Hindsight containers first (`scripts/headroom-up.sh --quiet`, `scripts/hindsight-up.sh --quiet`); `dev` adds file watch.

| Flag | Effect |
| --- | --- |
| `--private` | PII redaction on (forwarded to the pii-redaction extension flag; `agent:private` uses it and also starts Presidio) |
| `--new-session` | In-memory session: never written to disk, absent from the resume list (fleet workers use it so they cannot resume the orchestrator's session) |
| `--model <ref>[:<level>]` | Per-run model, thinking level included; unknown refs stop the boot rather than silently swapping models |
| `--provider <name>` | Restricts the `--model` lookup to one provider (needs `--model`) |

The bootstrap forwards only `--private` as an extension flag. The flags below belong to the global `pi` command, not to `npm run agent`.

### Global `pi` (the command you run daily)

| Flag | Effect |
| --- | --- |
| `--private` | Extension flag (pii-redaction): redaction on, sticky for the session |
| `--no-sandbox` | Extension flag (sandbox-bash): the single switch. In a human session it asks one confirming question at startup with the approving option first; a yes turns off the sandbox and every guard except the skill-audit gate for the top-level session. A non-human session ignores it with a warning. No mid-session switch |
| `--sandbox-grant` | Registered but ignored (grant presets were removed): add paths to `~/.config/nono/pi-local.json` instead |
| `--no-session` | In-memory session, not persisted |
| `--model <pattern>` / `--provider <name>` | Select the startup model (exact or fuzzy, `provider/id` and `:thinking` suffix); `--provider` requires `--model` |
| `--thinking <level>` | Set `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` |
| `-a`, `--approve` / `-na`, `--no-approve` | Trust / ignore trust-gated project-local files for this one run |
| `--agent-dir <dir>` | Use another config directory; beats `PI_CODING_AGENT_DIR` |

`pi --help` also lists flags registered by loaded extensions.

### Subcommands the repo relies on

```sh
pi install npm:@tintinweb/pi-subagents   # install a package (adds it to settings.json packages)
pi remove npm:<package>                  # remove a package and its settings entry
pi update                                # update Pi itself; a target updates a package
pi list                                  # list configured packages
pi config                                # configure which package resources load
pi mcp add|remove|list|login|logout      # manage MCP servers
```

**cmux shim trap**: inside cmux, the `pi` on `PATH` is a shim that turns subcommands into prompts. For `pi update`, `pi list`, and similar, call the real binary: `~/.local/bin/pi`.

## npm scripts

From `package.json`; all run from the repo root.

| Script | What it starts | When to run it |
| --- | --- | --- |
| `postinstall` | `scripts/patch-retry.ts` — re-applies the retry-backoff patch (LLM retry delay capped at 60 s from the 5th retry) to the repo copy and the global install; idempotent | Automatic on `npm install` |
| `predev`, `preagent` | Start the Headroom and Hindsight containers quietly | Automatic before `dev`/`agent` |
| `dev` | `tsx watch src/main.ts` — local bootstrap with file watch | Developing the stack |
| `agent` | `tsx src/main.ts` — local bootstrap session | Running this stack from the repo (also the cmux worker command) |
| `agent:private` | Headroom + Presidio, then the bootstrap with `--private` | Private (redacted) sessions |
| `smoke` | `scripts/smoke.ts` — extension and resource discovery check; collects every failure; `-- --expect-drift` (or `SMOKE_EXPECT_DRIFT=1`) turns global-copy drift into a warning | After sync or extension changes |
| `weigh` | `scripts/weigh.ts` — prints fixed context (registered and sent tools, per group), the settled-startup median over 5 time-limited starts, guard-code and test lines; only measures | Before and after a change to context, startup or code size; normal terminal only |
| `gate` | `scripts/gate.ts` — typecheck, test and smoke in one run; every check runs even after a failure, each exit code is printed, non-zero if any failed; `-- --expect-drift` goes to smoke only | Quality gate (one command) |
| `typecheck` | `tsc --noEmit` | Quality gate |
| `test` / `test:coverage` | `scripts/test-run.ts` runs `vitest run --configLoader runner` (coverage adds `--coverage`; the loader flag lets vitest start in sandboxed linked worktrees); max 8 workers via `TEST_WORKERS`. A full-suite run (no test files named) first takes a machine-wide lock, so full runs from several sessions take turns; it prints the holder while waiting and gives up after 20 minutes. Runs that name test files never wait. `PI_TEST_LOCK=off` skips the lock; `PI_TEST_LOCK_DIR` moves the lock folder (default `$TMPDIR/pi-coding-agent-full-suite.lock`). A plain full `npm test` skips sandbox-only tests for speed; `PI_TEST_SANDBOX=1 npm test` opts them in, and targeted or coverage runs always include them | Quality gate |
| `pi:patch-retry` | Re-apply the retry patch on demand | After global Pi updates |
| `pi:package-patches` | `check`/`apply` the patches in `.pi/patches/` onto installed packages; prints write failures to stderr (needs an unsandboxed shell or a Pi TUI start to write into installed packages); exit 0 applied/absent, 1 needed, 2 conflict | After `pi update`, a reinstall, or a sync |
| `pi:sync-global` | `scripts/sync-pi-config.ts push` — repo `.pi/` → `~/.pi/agent` (mirrors and deletes, never touching pi's own `install/` or `bin/pi`; `--dry-run`, `--allow-delete`, `--json` prints one JSON object on stdout instead of the text report). A push — real or `--dry-run` — prints a `Protected config changes (<n>)` list (one line per file) of the protected entries it makes live, before the change summary | After every repo config change; the dry run works in sandboxed bash in a human session, the push goes through `run_outside_sandbox` (one dialog) |
| `pi:pull-global` | `scripts/sync-pi-config.ts pull` — global → repo | After hand edits in the global runtime |
| `headroom:up` / `headroom:down` | Start/stop the Headroom compression proxy container (`127.0.0.1:8788`) | Daily use / troubleshooting |
| `presidio:up` / `presidio:down` | Start/stop the Presidio PII analyzer (first up builds a ~1.5 GB image; `127.0.0.1:5002`) | Before private sessions |
| `hindsight:up` / `hindsight:down` | Start/stop the Hindsight memory server (`127.0.0.1:8888`); `down` passes placeholder env because compose validates the three secret variables | When using memory |
| `worktree:gc` | `scripts/worktree-gc.sh` — dry run of the stale-worktree cleanup | Manually (the launchd job runs the installed copy) |

## `scripts/` entry points a human runs

Run from the repo root unless noted. Sync and container scripts are also reachable through the npm scripts above.

| Script | What it does | When |
| --- | --- | --- |
| `scripts/sync-pi-config.ts` | The bidirectional `.pi/` sync (push/pull) — see [sync-pi-config.md](../../scripts/sync-pi-config.md) | Via `npm run pi:sync-global` / `pi:pull-global`, in a normal terminal |
| `scripts/model-field-set.ts` | Sets one allow-listed non-secret field in `~/.pi/agent/models.json` (for example `maxTokens`); refuses routing (`baseUrl`, `api`, `headers`, …) and secret (`apiKey`) fields; validates, then writes atomically. No backup file on purpose — a `.bak` next to `models.json` is not a sync exclusion and a pull would import it into the repo | Manually, in a normal terminal (agents are denied the file) — see [setup.md](../setup.md) step 6.1 |
| `scripts/patch-retry.ts` | Retry-backoff patch, idempotent | Via `postinstall` / `pi:patch-retry` |
| `scripts/pi-package-patches.ts` | Package-patch check/apply CLI | Via `pi:package-patches` |
| `scripts/smoke.ts` | Extension/resource discovery smoke check; `--expect-drift` turns extension-copy drift into a warning | Via `npm run smoke [-- --expect-drift]` |
| `scripts/weigh.ts` | Measuring script; also loads itself into a print-mode Pi as an extension with one `weigh-dump` command to read the live prompt and tool list | Via `npm run weigh`, in a normal terminal |
| `scripts/gate.ts` | Runs typecheck, test and smoke, all of them regardless of earlier failures; prints each exit code | Via `npm run gate [-- --expect-drift]` |
| `scripts/test-run.ts` + `scripts/test-lock.ts` | Test wrapper and its full-suite lock: a folder made with `mkdir` holds the owner's pid, start time and cwd; a dead holder or one older than 30 minutes is taken over | Via `npm test` / `npm run test:coverage` |
| `scripts/headroom-up.sh` | Ensure the Headroom proxy runs; `--quiet` for pre-hooks | Via npm scripts; health: `curl -fsS http://127.0.0.1:8788/health` |
| `scripts/headroom-log-rotate.sh` | Rotate the proxy log inside the container | Automatic (weekly cron) |
| `scripts/presidio-up.sh` | Ensure the Presidio analyzer runs (build if needed, wait for `/health`) | Via `presidio:up` / `agent:private` |
| `scripts/hindsight-up.sh` | Start the Hindsight server; exits 0 without Docker, the iqRouter key, or the API token | Via `hindsight:up` / pre-hooks |
| `scripts/mcp-gateways-install.sh` | One-time install: one launchd user agent per Docker MCP gateway profile plus the bearer token file `.pi/mcp.json` reads | Once per machine ([mcp-gateways.md](mcp-gateways.md)) |
| `scripts/mcp-gateway-run.sh` | launchd entry point for one long-lived gateway on a localhost port | Automatic (launchd) |
| `scripts/wt-deps-install.sh` | Install the machine-wide `wt-deps` tool (`~/.local/bin/wt-deps`) and its Pi extension; `--claude-hook`, `--dry-run`, `--uninstall` | Once per machine ([wt-deps.md](wt-deps.md)) |
| `scripts/wt-deps.sh` | The tool itself: shares `node_modules` across worktrees by lockfile hash; `--hook` never installs | Installed by the line above |
| `scripts/worktree-gc.sh` | Conservative stale-worktree cleanup; `--apply` acts, `--days <n>`, `--root <dir>` | Manually or via launchd ([worktree-gc.md](worktree-gc.md)) |
| `scripts/worktree-gc-install.sh` | Copies worktree-gc to `~/.local/bin` and installs the `com.pi.worktree-gc` launchd agent (daily 09:30); `--dry-run`, `--no-load`, `--uninstall` | Once per machine |
| `scripts/nono-probe.sh` | Proves the nono profile: secrets stay unreadable, dev work still runs; `--time` measures startup | Sandbox troubleshooting |
| `scripts/server-env-relocate.sh` | Moves a server project's real env files to `~/.secrets/env/<project>/` with symlinks back | Once per Linux server project |
| `scripts/git-guards-e2e.sh` | End-to-end check of the macOS gh/ssh guards against real nono — run in a normal terminal, never inside Pi | Security-guard development |
| `scripts/git-pointer-check.ts` | Verifies git pointer files (worktrees) without running git; fails closed non-zero | Worktree/trust debugging |
| `scripts/check-extension-compat.ts` | Extension compatibility check | Developer tooling |
| `scripts/shell/pi-update.zsh` | `piupdate` zsh function: runs `pi update` on the global install that sessions load packages from; honors `PI_REAL_BIN` | After upstream releases |

## `bin/` helpers (`.pi/bin/`, synced to `~/.pi/agent/bin/`)

| File | What it does |
| --- | --- |
| `model-role` | Bash launcher for the role-to-model resolver; picks the synced `~/.pi/agent/bin/model-role.ts` over any checkout copy, finds node (nvm first), and execs it. Flags and exit codes: [configuration.md](configuration.md#pimodel-rolesjson--role-to-model-map) |
| `model-role.ts` | The resolver itself: `model-role -- <role> [--fallback [n]] [--chain] [--thinking <level>] [--json] [--file <path>]`; `model-role -- [<role>] --describe [--json]` prints every role with description, levels and numbered alternatives. `--fallback <n>` selects alternative n; `--thinking` must be a level the chosen option allows |
| `guard` | nono exec-intercept for `docker`, and on macOS `gh`, `ssh` (as git passes it), `glab`; the profile passes the tool name first and it starts `security/<tool>-guard-cli.ts`; any other name is refused (`guard refused: unknown tool …`, exit 126). docker: checks every call against `security/docker-policy.ts` before the daemon sees it — Mac: everyday Docker minus host takeover (binds stay inside the project, `system df`/`system info` read-only); server: compose lifecycle plus `ps`/`logs`/`pull`, everything else `NEEDS_HUMAN`; `--check -- <argv>` prints the decision (`allowed` / `docker refused: …` / `undecided without the daemon: …`, exit 0/126/125) without running anything. gh: reads the write allowlist (`~/.config/nono/pi-git-write.json`), sets `GH_CONFIG_DIR` from its `ghConfig` map. ssh: same allowlist. glab (macOS, read-only): allows `mr view\|list\|diff` (each needs `-R group/project` or a full https URL), `api` forced to `--method GET`, `auth status`, `version`; fixes `HOME`, `PATH`, and `GLAB_CONFIG_DIR` (`~/.config/glab-cli`), drops caller variables (`GITLAB_TOKEN`, `GITLAB_HOST`, proxies); everything else — writes, `--web`, GraphQL, URLs as endpoints — refuses with `glab refused: <reason>` and exit 126 |
| `fd`, `rg` | arm64 Mach-O binaries shipped so the sandbox has file-search tools |

guard runs automatically as the nono intercept for all four tools — you never invoke it by hand. It is the reason `docker`, `gh`, `ssh`, and `glab` still work inside sandboxed bash (glab read-only, macOS), and the reason everything else through them is refused.

## Tools this stack adds

Beyond Pi's built-ins (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`):

| Tool | Source | What it does |
| --- | --- | --- |
| `bash` (replaced) | `sandbox-bash.ts` | Every bash call and `!` command runs inside the nono sandbox |
| `git_worktree` | `sandbox-bash.ts` | Create/remove worktrees under `.worktrees/` on `handsoff/`/`hill-climb/`/`factory/` branches |
| `sandbox_grant` | `sandbox-bash.ts` | Lead-only: widen this session's bash read (or one write checkout) reach, probed and re-checked per command |
| `run_outside_sandbox` | `run-outside-sandbox.ts` | Run ONE command outside nono after a human dialog, a matching human-owned delegation file (`~/.config/pi/delegations/*.json`), or an agent approval the first agent granted (`~/.config/pi/agent-policy.json` commands join the delegation matcher); fails closed, audits every call; agent-started sessions get no dialog; `dryRun: true` reports the route and runs nothing |
| `approve_outside` | `run-outside-sandbox.ts` | Approve one exact outside-sandbox command for an agent this session started: one run of one exact command in one folder for one worker (`surface:N` it owns, or `pid:<own pid>`), before an expiry. Human sessions only; logged (grant and use lines) |
| `land_pr` | `land-pr.ts` | Land one pull request of the session's own repository after a single human approval: mark a draft ready, squash merge pinned to the shown head commit, fast-forward the main checkout, run the configured sync and after-commands, and clean up the branch and its worktree. Human-driven sessions only — an agent session is refused with `NEEDS_HUMAN` and no dialog; input `{ pr: <integer> }` and nothing else. Repository-specific commands come from the human-owned `~/.config/pi/land-pr.json`. See [gates-and-guards.md](gates-and-guards.md) ("Landing a pull request") |
| `cmux_orchestrate` | `cmux-orchestrate.ts` | Drive cmux from the pi process with a closed verb set (`ping`, `tree`, `read-screen`, `split`, `boot`, `send`, `send-key`, `close`, `signal`, `wait`, `pane`, `watch`); literal `surface:N` refs, caller workspace only; `send-key` and `close` act only on surfaces this session owns (booted, or created with `split`/`pane`; in-memory, empty after a pi restart — close leftover panes by hand in cmux; panes a lead booted belong to the lead's process, so the orchestrator cannot close them), `read-screen`/`wait`/`tree` stay open for any surface, every non-human session's `send` only to owned surfaces and its `boot` only onto its own splits, `send-key` `enter` goes through only onto a screen with an agent input box and no dialog, and `boot` refuses a target screen showing a dialog; `pane` asks the human (approving option first), refuses in agent-started sessions, refuses commands that would start an agent program with an unsandboxed flag, and exports `PI_AGENT_SPAWNED=1` first; `send` appends the `[time: …]` tag from the clock `boot` starts (`budgetSeconds` restarts it); `close` forces by default on an owned surface; a cmux worker may only `signal` and `ping`; bash cannot reach cmux (socket denied) |
| `set_pane_title` | `cmux-status.ts` | Set a cmux pane title (no-op outside cmux) |
| `personal_remember` | `hindsight-personal.ts` | Store one fact in the `personal` memory bank after a confirm dialog |
| `ask_user_question` | `@juicesharp/rpiv-ask-user-question` | Structured questions with options |
| `Agent`, `get_subagent_result`, `steer_subagent` | `@tintinweb/pi-subagents` | Delegation (models must come from the roles file) |
| Hindsight tools (`hindsight_search_pages`, `hindsight_read_page`, …) | official runtime, gated by `piSettings.json` | Per-repo memory, only in trusted interactive sessions |

## Debugging

- The `/debug` extension and its state: `.pi/extensions/debug.ts` and [.pi/docs/debug-extension-guide.md](../../.pi/docs/debug-extension-guide.md).
- Sandbox problems: `/sandbox`, then `nono why --self --path <path> --op read` ([gates-and-guards.md](gates-and-guards.md)).
- Gates warnings: `/gates` toggles them; they never block completion.
