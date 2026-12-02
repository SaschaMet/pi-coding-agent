# Gates and Guards

How the quality gates and path guards in `.pi/extensions/` decide. Source of truth is the code and its tests. This page explains them.

## Overview

| Extension | When it runs | What it does | Fails to |
| --- | --- | --- | --- |
| `gates.ts` | After each agent run settles (`agent_settled`) | Checks the final message against what actually happened. Shows a UI warning. | Open when git cannot answer |
| `read-boundary-guard.ts` | Before `read`, `write`, `edit`, `grep`, `find`, `ls` | Blocks paths outside the working directory unless approved or trusted. | Blocked |
| `write-boundary-guard.ts` | Before `write`, `edit` | Limits writes to the armed spec or plan scope. | Blocked once armed. Open while not armed. |
| `config-write-guard.ts` | Before `write`, `edit`, `ast_grep_replace` (apply) and `lsp_navigation` `rename`/`rename_file`/`executeCommand` (apply) | Asks the human before a write to protected config (entries under any `.pi` and under `~/.pi/agent` that later sessions load, execute or route); blocks without a UI. | Blocked |
| `security-guard.ts` | Before every tool call, and on each prompt (`input`) | Blocks `.env` and credential paths, dangerous shell commands, protected-branch and force pushes, hook bypasses, and secrets in prompts. Shares one policy with the Claude hook and the global git hook. | Blocked, and prompts dropped |
| `sandbox-bash.ts` | Every `bash` call and every user `!` command | Runs the command inside the nono OS sandbox: limits file reads/writes, env vars and sockets, and checks every `docker` call. | Blocked (bash refuses to run) |
| `tool-guards.ts` | Before every tool call; records every tool result | Blocks a call that keeps returning the same result, and a `cmux send` whose target pane is not traceable. | Blocked |
| `graphify-first-guard.ts` | Before `bash`, `grep`, `find` calls | Blocks the session's first text search while `graphify-out/graph.json` exists and no graphify query has run, redirecting to the graph. `# no-graphify` in the command bypasses. | Open when no graph exists |
| `degenerate-output.ts` | After each `iqRouter` reply (`message_end`) and before the run settles | Replaces an unreadable final reply with a notice, keeps the original in a hidden entry, warns, and retries once per run. | Continue (reply kept) |
| `subagent-delegation-policy.ts` | On input and before each agent start | Routes explicit delegation requests to the `Agent` tool. Adds delegation rules. | Continue |
| `subagent-rules-injection.ts` | Before a subagent starts | Adds `.pi/SYSTEM.md` to a subagent that lacks it. | Continue |
| `skill-audit-gate.ts` | Before each agent start, on `input` (`/skill:`), and before every tool call | Keeps only ledger-audited skills (name + tree hash) in the prompt; blocks reads, writes and bash tokens on unaudited skill folders and on the ledger. | Blocked (fail closed) |

## Install requirement

The project copy of each extension disarms itself when a global copy exists (`isShadowedProjectCopy`). Reason: project files load only in trusted projects, so project content must never be able to disarm a guard.

Result: guards and gates only act from `~/.pi/agent/extensions/`. Run `npm run pi:sync-global` after every change to an extension. Until then the old global copy acts.

## Gates (`gates.ts`)

Gates do not block tool calls. They run once per run, on `agent_settled`, after the run is fully done. Retries and compaction re-enter the loop without starting a new record. An aborted run gets no warning.

What it records during the turn:

- Each finished tool call and whether it errored. Blocked calls produce no result, so they are not recorded.
- The last assistant message with text.
- Paths that successful `bash` commands changed (see [Bash mutation detection](#bash-mutation-detection)).
- A baseline of `git status --porcelain -uall` taken at the start of the turn.

Checks at the end of the turn (`lib/gate-checks.ts`):

| Check | Fails when |
| --- | --- |
| `changes_disclosed` | A file is new in `git status` since the turn began and the final message does not name it. A full path counts. A bare file name counts only when it is unique among the turn's changes. A folder named with its trailing slash (`.review-work/`) counts for every file below it. The warning lists up to 10 paths; beyond that it groups them by their first two segments (`scratch/x/ (1234 files)`). |
| `artifacts_exist` | A successful `write` or `edit` names a path that does not exist on disk. |
| `files_non_empty` | A successful `write` or `edit` left an empty file. |
| `bash_mutations_disclosed` | A path changed by `bash` is not named in the final message. The name must stand alone: `docs/r` is not named by `docs/rx/a.md`. An absolute path inside the working directory also counts when named relative to it. A directory counts when a path inside it is named. |
| `verification_actually_ran` | The final message claims success ("tests pass", "typecheck is clean", "build succeeded") and no verification command ran this turn. |
| `review_ran` | A plan or spec is armed, every status marker in its `Changes` or `Execution Steps` section is `[x]`, the final message claims success, and the document's folder holds no `code-review-<YYYY-MM-DD>.md` (a second same-day review run adds `-2`, …). Any such file counts, whatever its date. An unreadable document is skipped. |

What counts as a verification command: `npm|pnpm|yarn|bun [run] test|typecheck|type-check|lint|build`, `vitest`, `jest`, `pytest`, `tsc`, `eslint`, `cargo test`, `go test`, `make test|check`.

Not treated as success claims:

- Sentences with negation ("not", "n't", "never", "fail", "unable", "cannot"). An honest "I did not run the tests" passes.
- Clauses about the future ("will", "would", "should", "must"). A clause ends at `,` `;` `:` or `—`, so "All tests pass, so it should ship" is still a claim.
- The list right after a planning heading. The heading must be a line of its own: "Done when", "Definition of Done", "DoD", "Acceptance criteria", "Next step(s)", "To-do(s)", or "Plan", with optional `#`, `**`, or `:`. Blank lines may sit between the heading and the first item. A blank line after an item ends the list.
- Not handled: quoted examples. "tests pass" inside quotes or backticks still counts as a claim.

On violation, the gate shows one UI warning (`ctx.ui.notify`, level `warning`) that starts with `[GATES]` and lists each failure. It never adds a message to the conversation and never starts an agent turn. You decide whether to ask the agent to fix anything. Without a UI (print or JSON mode), nothing is shown.

Fail-open cases: not a git repo, or `git status` fails. Then only the non-git checks run.

Control:

- `/gates` shows the status.
- `/gates on` and `/gates off` toggle it. The choice is saved per session branch. A new branch starts with gates on.

## Read boundary guard (`read-boundary-guard.ts`)

Applies to `read`, `write`, `edit`, `grep`, `find`, `ls`. Paths are resolved through symlinks, so a symlink cannot escape.

Decision order:

1. No path argument: block.
2. Path under global PI (`~/.pi`, or `PI_CODING_AGENT_DIR`): read-only tools pass. `write` and `edit` are blocked.
3. Path inside the working directory: pass.
4. Path inside a system temp folder (`/tmp`, `/var/tmp`, `$TMPDIR`, the macOS per-user folder), any of these tools: pass.
5. Path inside the bash read reach (project, caches, macOS `~/Projects` and vault, `pi-local.json` read paths), read-only tools: pass.
6. Otherwise: ask the user (Yes/No). Without a UI: block.

No project file widens this. A `.pi/trust.json` allowlist existed until 2026-11-30 and is now ignored: the agent can write inside the project, so it could have granted itself any path. Standing reach is the human-owned `~/.config/nono/pi-local.json` (reads); writes outside the project always ask.

Temp folders always count as temp, also when the working directory is inside one. A path that symlinks out of temp keeps its normal rule.

## Write boundary guard (`write-boundary-guard.ts`)

Keeps `write` and `edit` inside the scope of the approved spec or plan. It is off until armed.

### Arming

- Automatic: when a `write` or `edit` to `docs/specs/spec-*.md` or `docs/plans/plan-*.md` succeeds and no scope is armed, the guard arms itself from that file. The same holds one folder down: `docs/specs/<name>/spec-*.md` and `docs/plans/<name>/plan-*.md`. Other files in a document folder (research, reviews, `sub-plan-*`) never arm it.
- Manual: `/scope <path-to-spec>`. Use this in a new session.
- `/scope` shows the status. `/scope off` disarms.
- If a scope is already armed, a new spec or plan does not replace it. The agent cannot rewrite its own boundary. Run `/scope off` first.
- If the spec cannot be parsed and a scope is armed, the old scope stays. If none is armed, writes stay unrestricted and the guard tells you to fix the spec.

### Scope format

The spec needs a `Scope` heading (any level, optional number) with two labelled lists:

```markdown
## 2. Scope

**Modify:**
- `src/feature/`
- `test/feature.test.ts`

**Forbid:**
- `src/secrets.ts`
```

Rules:

- `Modify` needs at least one real entry. Placeholders (`...`, `none`, `tbd`, `path/to/file`) do not count.
- `Forbid` is optional.
- A plain path matches that file or everything under that folder.
- `*` matches inside one path segment. `**` matches any number of segments. `?` matches one character.
- The parser follows the spec template in `.pi/skills/create-spec/references/spec-template.md`. If the template's Scope section changes, change `lib/spec-scope.ts` with it. Otherwise the guard allows something different from what the spec says.

### Decision order for each write

1. Inside the system temp directory (resolved): pass.
2. Outside the working directory: block, or ask.
3. Matches `Forbid`: block, or ask.
4. The armed spec itself: pass.
5. Under `docs/specs/`, `docs/plans/`, `docs/research/`, including document folders such as `docs/specs/<name>/`: pass.
6. Matches `Modify`: pass.
7. Otherwise: block, or ask.

"Block, or ask" means: ask the user (Yes/No) when a UI exists. Without a UI it blocks.

Forbid and containment are checked before any allowance, so no allowlist overrides a denial.

### Changing the scope of an armed spec

A write to the armed spec that changes its Modify or Forbid lists needs a Yes from the user.

- The guard predicts the file after the edit. If it cannot predict it exactly, it asks.
- `widens`: a new Modify entry, or a dropped Forbid entry. Stop and re-grill the spec before continuing.
- `narrows`: anything else that changed. Add an Amendment to the spec.
- After the write lands, the guard re-arms only if the file on disk matches the approved lists.
- Notes and status markers in the spec do not trigger this.

## Config write guard (`config-write-guard.ts`)

The bash deny rules cannot reach the `write` and `edit` tools: they run in the Pi process, outside nono. This guard asks the human before a write to protected config lands.

- Protected config: the entries of a `.pi` folder — any `.pi`, at any depth, this repo or another, case-insensitive — and of `~/.pi/agent`: `extensions/`, `nono/`, `security/`, `bin/`, `npm/`, `local-packages/`, `settings.json`, `agents/`, `subagents.json`, `mcp.json`, `mcp-adapter.json`, `models.json`, `model-roles.json`, `patches/`, `headroom/`. Why these: later sessions load, execute or route them (extensions and guards are code; `nono`, `security` and `bin` are sandbox rules; the json files configure tools and model routing). One list (`lib/protected-config.ts`) feeds the Seatbelt rules, this guard and the sync listing, so they cannot drift. Symlinks are resolved before the check, so a link cannot smuggle a target in.
- Guarded tools: `write` and `edit`; `ast_grep_replace` with `apply: true`; `lsp_navigation` with `apply: true` and `operation` `rename` (the named file plus the whole workspace it may rewrite), `rename_file` (both the old and the new path) or `executeCommand` (names no target, so it counts as the whole workspace). Nested calls (codemode's `tools.write`, any event with a `parentToolCallId`) run the same check. Reads never block. A missing or unresolvable path blocks, and so does an internal error in the guard (fail closed).
- With a UI the human sees a dialog with three choices: "Allow once" (this call only; the next protected call asks again), "Allow config edits for this session", or "No". No answer within 120 s blocks the call with `NEEDS_HUMAN` (not "declined": nobody refused). The session choice covers only the session's own project `.pi` — paths inside the session cwd; `~/.pi/agent` and other repos' `.pi` ask on every call. The flag lives in memory and resets on `session_start`.
- Without a UI (subagents, print mode) the call is blocked with `NEEDS_HUMAN` in the reason, no dialog. There is no bypass flag or env var.
- Stacks with the other guards: the read boundary guard blocks `write`/`edit` under `~/.pi` on its own (see Read boundary guard), and a protected edit outside the cwd can draw both prompts (accepted risk).
- Linux: Landlock cannot deny inside the project folder, so the bash rules do not exist there; this tool guard is the only layer (known gap, accepted).

Rollback: delete `config-write-guard.ts`, then `npm run pi:sync-global`.

## Security guard (`security-guard.ts`, `.pi/security/`)

One policy for PI, Claude Code, and git on this machine. History, decisions, and verification: [security-guard-history.md](security-guard-history.md).

- `.pi/security/policy.ts` holds the rules as data. `guard-core.ts` evaluates them. It is pure and runs under plain `node`.
- Adapters: the PI extension `security-guard.ts`, the Claude hook `guard-cli.ts`, and the git pre-commit hook (`guard-cli.ts pre-commit`, reached through `git-hooks/dispatch`).
- Tool names: an MCP tool `mcp__<server>__<tool>` is checked as `<tool>`, in both adapters. Through claude-bridge pi's guard checks the call first and, for `claude-bridge` models, writes a one-use record `<agent dir>/state/guard-judged/<tool call id>` (allow or deny). For `mcp__custom-tools__*` the Claude hook skips its own check only when the record for that exact `tool_use_id` names the same tool; it waits up to 1.5 s for that record and deletes it on a match. Otherwise it checks the call too. Why: a hook deny ends the whole bridge turn, while pi's deny is a tool error the model can react to. A shell call without a string `command` is denied. Known limit: `mcp__custom-tools__codemode` runs JavaScript that can call tools; the hook sees only the `codemode` call, not the calls inside it.
- Install: sync ships the files to `~/.pi/agent/security/`. The human runs the one-time git and Claude commands in `scripts/sync-pi-config.md`. Sync never writes global git config or `~/.claude/settings.json`.

What it blocks:

| Rule | PI and Claude tool calls | Prompts | git commit |
| --- | --- | --- | --- |
| `.env`, `.env.*` (not `.example`, `.sample`, `.template`, `.dist`, `.defaults`, `.vault`) | Any path input, `grep`/`find` globs, shell commands. Shell words are checked as bash would expand them: quotes removed (`.e''nv`), one level of braces (`.e{n,}v`, letter ranges like `.{e..f}nv`; more than 64 results is blocked), both sides of a redirect inside a word (`cat<.e*`, `cat .e*>&2`), unquoted globs whose fixed start can become the name (`.e*`, `.[!x]nv`), and `find -name`/`-path` patterns, which match dotfiles. A backslash before `.env` in bash is regex text (`grep "process\.env"` runs), except in file-name filters (`find -regex`, `rg -g`, `grep --include`). PowerShell words split on `\` and escape with a backtick | | Staged file names |
| Env dumps: `printenv` without a name, `env` without a command, `export -p`/`declare`/`typeset` with only flags, bare `set`, `docker compose config`/`convert` (unless `--services`, `--volumes`, `--profiles`, `--images`, `--networks`, `--hash`, `-q`), `docker inspect` without a plain field format, `debug:dotenv`, `/proc/<pid>/environ`, PowerShell `env:` drive | Shell commands, at the start of a command (also after `{`, `!`, `if`, `then`, `do`, `function NAME {`, …), after a wrapper (`sudo`, `timeout`, `xargs`, `env`, …), or after `docker exec`/`run` and `kubectl exec`. Docker global options (`--context`, `-H`, …) are skipped. `docker inspect` runs only with literal text and `{{.Field.Path}}` actions. `printenv NAME` and `$env:NAME` read one variable and run | | |
| Credential paths: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.npmrc`, `*.pem`, `*.key`, `secrets/` | Any path input, shell commands | | |
| Push to `main`, `master`, `production`, `release/*`; force push (`--force-with-lease` is allowed); deleting a protected branch | Shell commands; a bare push uses the current branch, and an unknown branch blocks | | |
| `rm` with `-r`/`-f` on `/`, `~`, `$HOME`, or a direct child of them; pipe-to-shell; exfil hosts; `--dangerously-skip-permissions` | Shell commands | | |
| `--no-verify`, `git commit -n`, any change of `core.hooksPath`, `git config --remove-section core`, writing `include.path` | Shell commands | | |
| Hiding `~/.gitconfig`: any `GIT_CONFIG_GLOBAL=` word; `HOME=`, `unset HOME`, `env -i`/`env -u HOME` with git in the command | Shell commands | | |
| All shell rules inside `sh`/`bash`/`zsh`/`dash -c '…'`, up to 3 levels deep (deeper is blocked) | Shell commands | | |
| Secret patterns (block mode) | | Dropped with the pattern name and "If this was a real key, rotate it now." | Commit fails |
| 64-hex and generic `key = value` patterns (warn mode) | | Warning only | Warning only |

Fails closed:

- PI: when `policy.ts` or `guard-core.ts` cannot load, every tool call blocks and every prompt is dropped. Fix it from a plain shell with `npm run pi:sync-global`.
- Claude: the hook command is `/usr/bin/perl -e 'alarm shift; exec @ARGV' 25 node "$HOME/.pi/agent/security/guard-cli.ts" || exit 2`, with `timeout: 30`. Every deny and error exits 2. The alarm kills a check still running after 25 s, before Claude's timeout, so a slow check blocks the call. `check-install.ts` warns when a guard hook has no `alarm` or does not end in `|| exit 2`.
- git: a missing `node` or policy fails the commit. More than 5 MB of staged text (lockfiles excluded) fails the commit.
- Sync: `push` refuses a policy that does not load and writes nothing.

The git dispatcher hands each hook (14 names) to the repo's own `.git/hooks/<name>` with the same arguments and stdin, so repo hooks keep running.

Rollback: `git config --global --unset core.hooksPath`, `git config --global --unset core.excludesFile`, and remove the hook entries from `~/.claude/settings.json`.

## Sandboxed bash (`sandbox-bash.ts`)

The security guard reads command text. Code that the command starts (`node -e`, an npm install script) never passes through it. The sandbox limits that code at the kernel level.

- Layers: `security-guard` checks the text first. Then `sandbox-bash` runs the command as `exec <nono> -s run --profile <file> --allow-cwd -- /bin/bash -c '<command>'`.
- Engine: `nono` (>= 0.82.0), found on `PATH` outside every writable folder. macOS: `brew install nono` (Seatbelt). Linux server: the `.deb` from the nono releases (Landlock). Details and updates: [server-procedures.md](server-procedures.md).
- Profile: `.pi/nono/pi-bash.json`, synced to `~/.pi/agent/nono/`. Each session renders it into `~/.pi/agent/sandbox-run/<pid>-<hex>.json` (plus a rendered docker config) and adds `~/.config/nono/pi-local.json` when present. Sync never touches `sandbox-run/` or `sandbox.json`. A vanished session file blocks bash until restart.
- Threat model: untrusted code that bash runs. It does not stop a prompt-injected agent (see accepted risks).
- Scope: synced globally. `PROJECT_ONLY_EXTENSION_FILES` in `scripts/sync-pi-config.ts` is empty, so a push copies `sandbox-bash.ts`, `lib/sandbox-bash.ts`, `nono/`, `bin/docker-guard`, `bin/gh-guard`, `bin/ssh-guard` and `security/` to `~/.pi/agent`. The sync is a human step on the Mac and on the server (`git pull`, then `npm run pi:sync-global -- --dry-run`, review the `Would delete` list, then the real run). Push and `--dry-run` print a `Protected config changes (<n>)` heading with one line per file before the change summary; review them before they go live.
- `/sandbox` shows the state, the profile path, the sockets, the project access (`no project access` for an unsafe start folder), whether `pi-local.json` is loaded with its extra paths, the `Git guards:` line (macOS: the agent socket the ssh sandbox got, and the write allowlist as `<n> repos`, `missing` or `invalid`), and the hint `nono why --self --path <path> --op read`. The footer shows `sandbox: …`, `sandbox OFF`, or `bash blocked: nono unavailable`. The extension sets `SANDBOX_RUNTIME=1` in the command env; nono sets `NONO_CAP_FILE`.
- Fail-safe on a failed load: Pi skips an extension whose load throws. At startup it then exits, but on `/reload` and in subagent sessions it continues with the built-in, unsandboxed `bash`. `sandbox-failsafe.ts` closes that gap: it blocks `bash` calls and user `!` commands ("bash blocked: the sandbox extension did not load; restart pi after fixing the load error") unless `sandbox-bash.ts` answers a ping on the session event bus. The check runs at call time, and the file imports nothing from `lib/` or `security/`.
- Start-up: the docker config render runs as an async child process, concurrently with the nono probe; bash stays inactive until both settle. The `launchctl getenv` and `ssh -G github.com` calls in `lib/sandbox-bash.ts` stay synchronous (2 s timeout each; they sit inside synchronous profile building).

Default policy:

| Area | Allowed | Denied |
| --- | --- | --- |
| Network | Everything (no deny list: a deny list would switch nono to proxy mode and block direct connections) | — |
| Read | The project, temp folders, caches, `~/.pi/agent/{bin,skills,skill-library,security,nono,npm/node_modules,extensions,local-packages}`, and on macOS `~/Projects`, the Obsidian vault and `~/Library/Preferences` | `~/.ssh`, `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, `~/.claude/.credentials.json`, `~/.config/gh`, `~/.secrets`, dot-env files (macOS: any `.env*` path except the `.example`-style suffixes and, for tests, files under the real temp folder; Linux: Landlock cannot deny inside a granted folder, so server dot-env files live under `~/.secrets/env/` behind symlinks) |
| Write | The project, `$TMPDIR`, `/tmp`, `/var/tmp`, `~/.pi-sandbox` (npm and Playwright caches) | `.git/config`, `.git/hooks` and git pointer files (macOS), everything outside the grants |
| Protected config | Reads pass, like the rest of the project | Writes and links (macOS, case-insensitive) to the protected entries — see the Config write guard section for the list — under any `.pi` at any depth in the start folder. Git steps that rewrite those files (`checkout`, `rebase`, `stash pop`, `pull`) and `npm run pi:pull-global` fail from sandboxed bash; run them in a human terminal or `pi --no-sandbox`. Linux: Landlock cannot deny inside the project folder, so on Linux only the config write guard applies |
| Env vars | Everything else | Names matching `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `API_KEY`, `_KEY`, `CREDENTIAL`, `AUTH`, so `SSH_AUTH_SOCK` too (the ssh command sandbox gets it set at render time) |
| Unix sockets | cmux's socket (lead or worker), `$TMPDIR/tsx-<uid>/` (tsx IPC for tests) | All others, including the Docker socket and the SSH agent. macOS nono leaves pathname sockets open while the network is open (`nono why --unix-socket` says `macos_socket_unrestricted`), so each session denies the SSH agent's launchd folder (or the exact socket) at render time, plus every agent the ssh config names for `github.com` (`IdentityAgent`) and the 1Password and Secretive agent sockets when they exist |
| Commands | `docker` only through `docker-guard`; macOS: `gh` only through `gh-guard`, `ssh` only through `ssh-guard` | `sudo`, `su`, `doas`; nono's default `dangerous_commands` groups are excluded so `rm`, `mv`, `cp`, `npm` run |
| Other | macOS: the gh token and the SSH agent reach only the `gh` and `ssh` command sandboxes (see GitHub below) | Linux: no SSH agent and no gh token, so `gh`, `git push` and SSH `fetch` stay human steps |

The file tools follow the same read rule for the profile: a path the profile lets bash read, `read`, `grep`, `find` and `ls` may read without a prompt. Targets outside it keep the guard's prompt (TUI) or block (no UI). A path a lead granted with `sandbox_grant` is reachable from bash only; the file tools do not follow it. Dot-env files, credential paths and `~/.secrets` are refused by `security-guard`; the read-boundary guard blocks them too, without its prompt, since a "Yes" there could not help.

Per-machine extras: the human creates `~/.config/nono/pi-local.json` with extra `read`, `allow` and `write` paths (and their `*_file` variants). Grants only: a `deny` removal, a command policy or invalid JSON blocks bash. An agent never writes it. The old `--sandbox-grant` presets and `sandbox.json` domain lists were srt-only; the flag is ignored with a warning.

### Persistent runner (macOS)

On macOS, the first bash command starts one long-lived `nono` for the session; inside it a small Node runner starts each command as its own `/bin/bash -c` in its own process group. The per-call `exec <nono> -s run …` path stays for Linux and for the switch below.

- Restart: the runner is killed and a new one starts when the sandbox profile is rewritten (a `sandbox_grant`) or the cwd changes, because nono applies its rules only at start.
- Nothing a command starts outlives it: a background `cmd &` dies when its command ends, and no shell state (`cd`, exported variables) reaches the next command.
- A rule change stops commands still running with "sandbox rules changed; command stopped, run it again".
- Fail closed on runner death: a command running when the runner dies fails with a message naming the lost sandbox runner, and the next command restarts the runner once per death.
- A failed start plus one retry falls back to per-call nono for the session (footer and a one-time warning "sandbox runner failed; per-call sandbox"), never to unsandboxed bash.
- `pi --no-sandbox-runner` restores the per-call path for that session.
- Idle runners of finished sub-agents live until pi-subagents removes the session (~10-11 min).
- Linux is unchanged: per-call nono, as before.
- `nono ps` lists one nono session per runner, not one per command; the pi session file is the per-command record.

### Lead grants (`sandbox_grant`)

The `sandbox_grant {path, access, reason}` tool (registered only in `sandbox-bash.ts`) adds one path to the calling session's own profile until the session ends (the next `session_start` or shutdown). `access` is `read` (default) or `write`. It works on macOS and Linux and never asks the owner: no grant shows a prompt. `~/.config/nono/pi-local.json` stays human-owned.

- Who: a lead, proven by presence, never by absence. Needed: an interactive UI, no worker marker (`WB_WORKER=1`, a non-`term_` `ORCA_TERMINAL_HANDLE`, `CMUX_PI_HOOKS_DISABLED=1`; a leftover non-`term_` `ORCA_TERMINAL_HANDLE` from the retired Orca setup also still counts), the session's own `Agent` tool coming from the pi-subagents extension (a subagent's `Agent` is injected as `<sdk:Agent>`, and the extension returns early inside child sessions), no subagent tag in the system prompt, and the Pi TUI (rpc and other modes are never a lead). A missing proof answers `NEEDS_LEAD: <missing proof>`.
- Write on macOS: a folder only, which is a git checkout (a `.git` entry in it or in a parent below the root) or lies inside one, under `~/Projects` and not the root itself (real paths, letter case ignored). Refused: a path with a `.git`, `.pi` or `.claude` part, a folder that contains the session's own git common folder or nono's binary. One Seatbelt rule write-denies anything named `.git`, `.pi` or `.claude` below the grant, so hooks, git config, Pi extensions and Claude hooks stay unwritable; edits there go through the `edit` tool with its prompt. A write grant replaces a read grant on the same path; a read request on a write-granted path answers `already granted write`.
- Linux: read and write only inside `~/server`, never `~/server` itself. One walker (4 levels, skips `.git` and `node_modules`, 20 000-entry cap that refuses) refuses a plain `.env*` file (any grant; template suffixes pass) and a `.git`, `.pi` or `.claude` entry (write); a write path with a `.git`, `.pi` or `.claude` part is refused too. Both scans re-run before every command and drop a failing grant with a warning. A write grant ends after 60 minutes, with a notice at grant time; read grants last the session. Landlock cannot deny inside a granted folder, so the scans and the end time replace a deny rule. A Linux read grant cannot run files there (Landlock read has no exec); a write grant can.
- Never granted, nor any folder that holds one: credential homes and files from `.pi/security/policy.ts`, `~/.gnupg`, `~/.netrc`, `~/.docker`, `~/.git-credentials`, `~/.config/gh`, `~/.config/nono`, Pi's `auth.json`, `models.json`, `sandbox-run` and `sessions`, `~/.config/orca` and `~/.orca` (leftover Orca data), `~/.local/state/nono`, `~/Library/Keychains`, and the personal folders (`~/Documents`, `~/Desktop`, `~/Downloads`, `~/Pictures`, `~/Movies`, `~/Music`, `~/Library` except `Caches`, `/Volumes`). Also `/`, `$HOME` and its parents. A refusal reads `refused: <rule>`.
- Both platforms: a write grant never contains a folder on Pi's `PATH`.
- Safety: a nono probe on a sibling `.probe` profile must pass before the live profile changes, and each grant's real path is checked again before every bash command (a swapped symlink drops the grant with a warning).
- Visible: a notice, `sandbox: nono +N grants` (and `(W write)`) in the footer, `Lead grants:` lines with the access in `/sandbox`, and a `sandbox-grant` session entry with `access` (and `expiresAt` for a Linux write).
- Accepted risk (read): a lead steered by text it read can grant itself a readable path and send the content out, because bash has open network. Limits: the protected list, `~/server` on Linux, visible grants.
- Accepted risk, Critical (macOS write, no click): a steered lead writes into another checkout and plants files that run later outside the sandbox (`package.json` scripts, `Makefile`, `.husky/`, `AGENTS.md`). Limits: one checkout per grant, `.git`/`.pi`/`.claude` read-only, visible grants. Review agent-written files before you run them outside Pi.
- Accepted risk, Critical (Linux, no human in the loop): a lead or bot, possibly steered by an outside message, opens a folder under `~/server` whose files later run on production. Limits: `~/server` only, no `.git` or plain `.env*` inside, re-check before every command, 60-minute end for write, visible grants.
- Workers and subagents report `NEEDS_LEAD: <path> <read|write>`; the lead grants itself and runs the command itself.
- Verifying Seatbelt rules: `nono why` ignores `unsafe_macos_seatbelt_rules` and reports such paths as `ALLOWED`. Only a real `nono -s run --profile <file> -- /bin/bash -c 'touch <path>'` proves a deny. Checked 2026-11-30: `.git`, `.pi`, `.claude` and a hard link to `.git/config` are denied under a write grant.

### Docker (`docker-guard`)

Every `docker` call runs a checker (`.pi/security/docker-policy.ts`, launched by `.pi/bin/docker-guard`) before the daemon sees it. It refuses with `docker refused: <reason>` and exit 126.

- Both hosts: refused are host binds outside the project, volume options with a device outside the project, `--volumes-from`, `plugin`, `--privileged`, `--cap-add`, `--device`, `--security-opt`, host namespaces, `-H`/`--context`, compose files with the same patterns, and any unknown flag. Direct connections to the Docker socket are refused too.
- Both hosts: a bind mount whose resolved source is at or below `<project>/.git`, `.pi` or `.claude` is refused (`-v`, `--volume`, `--mount type=bind`, compose volumes, volume `device` options; compared case-insensitively). `docker cp` follows the same rule for its host side, in both directions. The sandbox denies writes there because planted code runs later outside it, and the daemon runs outside the sandbox. Known limit: mounting the whole project (`-v "$PWD:/app"`) still exposes those folders; refusing it would break normal Docker use.
- Mac: everyday forms (`run`, `build`, `compose`, `-e`, `-p`, `--env-file` inside the project, and so on).
- Server: `compose up -d`, `down`, `ps`, `logs`, `pull`, `restart`, `build` inside the project, plus `ps` and `logs`. `exec`, `run`, `cp` and `--env-file` end with `NEEDS_HUMAN: … human-only on the server`.
- Docker credential helpers do not run in the sandbox (a rendered config without `credsStore`); `docker login` and private-registry pulls end with `NEEDS_HUMAN`.
- Known gap: a compose file can change between the check and the run (TOCTOU).

### GitHub (`gh-guard`, `ssh-guard`, macOS)

`gh` and `ssh` each run in their own nono command sandbox; only there can `gh` read `~/.config/gh` (the token) and `ssh` read the ssh config, `known_hosts` and reach the SSH agent socket. Private key files stay unreadable everywhere; the agent signs. Session bash, a copied binary and `/usr/bin/ssh` called by path get none of it. A guard refuses with `gh refused: <reason>` or `ssh refused: <reason>` and exit 126; every guard error refuses.

- Write allowlist: `~/.config/nono/pi-git-write.json`, `{"write": ["owner/repo", ...]}`, case-insensitive, read on every call. Only the human edits it; session bash and Pi's file tools cannot read it (`policy.ts`). Missing or broken: no writes, reads and fetch keep working. A file created after the session started needs a Pi restart (nono drops a missing path from the grant).
- One gh account per GitHub owner: `"ghConfig": {"<owner>": "/absolute/path/.gh"}` in the same file (the folder must be named `.gh`; anything else makes the file invalid). gh-guard sets `GH_CONFIG_DIR` from the repo the call targets (`-R`, the positional repo, or a `repos/<owner>/<repo>` API path); everything else uses `~/.config/gh`. A caller's own `GH_CONFIG_DIR` (direnv) never reaches gh. At session start each mapped folder (real path) becomes readable by the gh command sandbox and is denied to session bash; any `.gh` path segment is a credential path for Pi's tools. Keep the folder at the project root: a session may rename a folder between the root and it (Pi warns). URL arguments and API paths with `..`, `//`, `%` or `{…}` are refused, so the account always matches the repo gh calls. The token must sit in the folder's `hosts.yml`: the gh sandbox cannot reach the macOS Keychain, gh's default store, so log such an account in with `--insecure-storage` (the e2e script checks).
- `ssh-guard`: only the argv git sends (`[-o SendEnv=GIT_PROTOCOL] [-p <port>] [-4|-6] <host> "git-upload-pack|git-receive-pack '<owner>/<repo>'"`), only hosts whose `ssh -G` hostname is `github.com` (so `github-business`-style aliases count by where they lead). Fetch from any repo; push only to a listed repo. Shells, port forwarding, `-o`/`-F`/`-i`, LFS and `git-upload-archive` are refused. The guard does not choose the key: the ssh config does, so the account GitHub sees is the one the config's key belongs to.
- Which key ssh offers: the guard passes the ssh-agent socket through, and the ssh command sandbox may read `~/.ssh/config`, `known_hosts`, the write allowlist and every `~/.ssh/*.pub` (scanned into each session profile at start). Private key files stay sealed by design — the agent signs. A per-account push needs a `Host <alias>` block in `~/.ssh/config` (`HostName github.com`, `User git`, `IdentityFile ~/.ssh/<key>`, `IdentitiesOnly yes`) plus that key in the agent (`ssh-add --apple-use-keychain ~/.ssh/<key>` in a normal terminal), and then pushes go through `git@<alias>:<owner>/<repo>.git` or the repo's `remote.origin.pushurl` — the guard resolves the alias to github.com. The e2e script's ssh checks push to the plain `git@github.com` URL, so they prove the default account, not an alias.
- Two denial signatures, two different causes: `no such identity: ~/.ssh/<key>: Operation not permitted` together with `Permission denied (publickey)` means the `.pub` matched no key in the agent — have the human load it with `ssh-add`; never widen the profile to read private key files. `Permission to <repo> denied to <account>` means the guard let the push through and GitHub refused the authenticated account — the ssh config picked the other account's key; fix the alias or the agent, not the guard.
- `gh-guard`: repo-scoped commands need `-R owner/repo` (no guess from the folder). Reads on any repo; writes only on listed repos and only `pr create/edit/comment/review/merge/close/reopen/ready/update-branch`, `issue create/edit/comment/close/reopen`, `run rerun/cancel`, `workflow run`, `release create/edit` (notes only). File input only from stdin (`--body-file -`); each subcommand has a fixed flag table; a URL as a write target is refused. `gh api`: GET anywhere on `api.github.com`; non-GET only under `repos/<owner>/<repo>/issues/` and `/pulls/` of a listed repo; GraphQL `mutation`, `--input` for GraphQL, `-F k=@file`, `--verbose` and method-override headers are refused. Refused outright: `auth` (except `status` without `-t`), `extension`, `alias`, `config`, `ssh-key`, `gpg-key`, `gist`, `org`, `project`, `codespace`, `repo create/fork/delete/rename/archive/edit/sync/deploy-key`, `secret`, `variable`, `cache`, label writes, issue transfer/delete/lock/pin, release upload/delete, `run delete`, `workflow enable/disable`, `pr merge --admin`, and anything unknown. `repo clone` and `pr checkout` name the `git` command to use instead.
- `gh pr create` runs git: the gh sandbox reads the git config files (`@git:config-files`, under `fs_read_file`: they are files) and `@git:common-dir`, may run only gh, git and node, and the guard turns off fsmonitor, hooks, askpass, credential helpers, signing, pager, editor and the system git config. Caller variables (`GH_*`, `GIT_*`, proxies) never reach gh; `HOME` and `PATH` are fixed, so a caller cannot swap the allowlist or plant a `git`.
- The launchers leave a working folder their sandbox cannot read (`ssh-guard` always runs from `/`; `gh-guard` stays in the caller's folder when it can read it): node dies on `uv_cwd` otherwise.
- All three launchers (`gh-guard`, `ssh-guard`, `docker-guard`) start node on /dev/null and hand the caller's stdio to the real tool on fd 3-5: node aborts at start-up (exit 134, no message) when it cannot `fstat` a redirected output file, which a command sandbox cannot. A crash before the checker's verdict ends as `<tool> refused: checker crashed (exit N)`.
- Only SSH remotes (`git@…`, `ssh://…`, ssh config aliases) go through `ssh-guard`. A push to an `https://` remote has no credentials in the sandbox and stays a human step; `gh auth git-credential` (the HTTPS helper) is refused.
- Live check and deploy: `bash scripts/git-guards-e2e.sh [--deploy]`, in a normal terminal (nono cannot start inside Pi). It renders the session profile per test repo, stages the guards in `~/.pi-e2e/agent`, runs every live acceptance check through `nono run`, and with `--deploy` copies the guard files to `~/.pi/agent` only after zero failures. `nono profile validate` and `nono why` do not catch runtime errors such as a file under `fs_read`.
- Accepted risks: inside a listed repo an agent may do what the commands above allow, including a force push by script and a workflow push that reaches that repo's Actions secrets (list only repos whose secrets you would hand an agent). The token keeps its `admin:public_key` and `gist` scopes; the guard refuses the commands that use them.

### GitLab (`glab-guard`, macOS, read-only)

`glab` runs in its own nono command sandbox; only there can it read `~/.config/glab-cli` (the token). It runs in `/` with no `git`; it may write only `~/.config/glab-cli` (glab takes a `config.lock` there on every run). The guard refuses with `glab refused: <reason>` and exit 126.

- Allowed: `mr view <id>`, `mr list`, `mr diff <id>` (each needs `-R group/project` or `-R https://host/group/project`), `api <path>` forced to `--method GET`, `auth status` (no `--show-token`), `version`, `--help`.
- Refused: every write, `--web`, `api` with another method, `--input`, `--form`, `--header`, `-F key=@file`, GraphQL, a URL or `//`, `.`, `..` path as endpoint, and anything unknown.
- The guard fixes `HOME`, `PATH`, `GLAB_CONFIG_DIR` (`~/.config/glab-cli`) and drops caller variables (`GITLAB_TOKEN`, `GITLAB_HOST`, proxies).
- Setup (human, once): `brew install glab`; `GLAB_CONFIG_DIR=~/.config/glab-cli glab auth login --insecure-storage --hostname <host> --stdin < tokenfile` with a `read_api` token. glab 1.134 defaults to the Keychain (unreachable from the sandbox) and, on macOS, to `~/Library/Application Support/glab-cli`; the guard always sets `GLAB_CONFIG_DIR`; restart Pi so nono grants the new folder.

Fails closed. Bash is blocked for the session, with the reason in the notice (`bash blocked: nono unavailable (<reason>)`), when:

- `nono` is missing, older than 0.82.0, or its probe fails.
- The profile or a present `~/.config/nono/pi-local.json` is missing or invalid.
- Linux: the start folder holds a plain dot-env file (the message names `bash scripts/server-env-relocate.sh --apply`).
- No session started within 30 s.

`read`, `write`, `edit`, `grep`, `find` and `ls` keep working, so an agent can report. If pi starts in `/`, `$HOME`, `~/.pi`, `~/Library` or `~/.config`, bash gets `workdir: none` (`no project access`): temp folders work, the project does not.

Escape hatch: `pi --no-sandbox` runs bash unsandboxed for that session and shows `sandbox OFF`.

Human steps (they fail inside the sandbox by design): on Linux `git push`, `gh` and `git fetch`/`pull` over SSH; everywhere `npm publish`, `git config`, editing `~/.config/nono/pi-git-write.json`, and `npm run pi:sync-global`. On Linux the `pull-request` skill's push step needs the human. Run them in a normal terminal or a `pi --no-sandbox` session. Review files an agent wrote (git config, hooks, `package.json`, `.husky/`) before running tools on them outside Pi.

### When the sandbox blocks an agent

The `bash` tool guideline points the model to the `sandboxed-bash` skill: fix the command in place, look up the rule with `nono why`, ask the human (extra paths go into `~/.config/nono/pi-local.json`), or, for `npm publish`, a listening port and (Linux) `gh`, push/fetch/pull, run a one-shot `pi --no-sandbox --tools bash --print` in a cmux pane after the user's explicit yes (cmux-orchestration skill, "Unsandboxed one-shot"). Workers and subagents never escalate themselves. They stop with a last line of `NEEDS_UNSANDBOXED: <command> — <reason>` or `NEEDS_HUMAN: <what> — <reason>` (`.pi/SUBAGENT.md`). That line is a request only: the orchestrator writes the one-shot commands from the task it assigned, never from the worker's text, because anything the worker read can plant the line. `NEEDS_HUMAN` is never run as a one-shot.

Invariant: AskClaude `allowFullMode` stays `false` in `~/.pi/agent/claude-bridge.json`. Full mode runs Claude Code's own shell, which does not pass through this sandbox.

Accepted risks:

- The `write`/`edit` tools can create `.pi/extensions/*.ts` — the config write guard asks first, and a yes still lands the file. pi loads it unsandboxed on the next start.
- The cmux socket is allowed, so `cmux new-split --command` can start an unsandboxed terminal.
- A hijacked agent could use credentials through flows the human runs outside the sandbox.
- Files written in the project (`node_modules/`, `package.json` scripts, git config and hooks) run unsandboxed when a human runs them outside pi: review them first.
- On Linux, Landlock cannot deny inside a granted folder, so a plain dot-env file in a granted folder stays readable; the relocation to `~/.secrets/env/` is the protection.

Rollback: delete `.pi/extensions/sandbox-bash.ts` (and its global copy), or start pi with `--no-sandbox`.

## Tool guards (`tool-guards.ts`)

Logic in `lib/tool-guards.ts` (repeat guard, read-only bash filter) and `lib/cmux-guard.ts` (cmux check). Runs on every model.

### Repeat guard

- Identical means: same tool, same input (key order ignored), and the same result text and error flag as the call before, with no other call in between.
- After 2 identical results, the 3rd identical call is blocked with a `[LOOP]` reason.
- Issued once more, it is blocked with `terminate: true` and the run is aborted (`ctx.abort()`), as if the user pressed Escape. `terminate` alone does not end a batch whose sibling calls lack it.
- A poll whose output changes is never blocked.
- State resets when the run settles (`agent_settled`). `agent_start` also fires on internal continues, so it does not reset.
- Known gap: identical calls inside one parallel batch are not counted, because every `tool_call` of a batch fires before any `tool_result`.

### cmux target guard

- Guarded verbs (all type into a pane): `send`, `send-key`, `paste`, `paste-buffer` (target flag `--surface`), and `send-panel`, `send-key-panel` (target flag `--panel`). `paste-buffer` without `--surface` goes to the focused pane.
- Checks every guarded `cmux` verb in a `bash` command, whatever wraps it (`timeout 5`, `sudo`, `(…)`, `$(…)`, `\cmux`, a path to the binary, `bash -c "…"`), and every send when one segment holds several. Skipped: text printed by `echo` or `printf`. Line continuations (`\` + newline) are joined first.
- Every occurrence of a repeated flag is checked. A backtick value counts as a variable.
- Global options before the verb are skipped (`cmux --socket /s send …`). Flags end at `--`, so text after it never counts as a target. A quoted or backslashed `cmux` (`"cmux"`, `c\mux`) counts as cmux.
- A command substitution is checked on its own, even inside double quotes or an `echo`: `echo "$(cmux paste x)"` is blocked.
- A computed verb (`cmux $v …`) is blocked, because it may expand to a typing verb. `--help` always passes.
- Pane placement: verbs that open a pane (`new-split`, `new-pane`, `new-surface`, `split-off`, `drag-surface-to-split`, `open`, `diff`, `markdown`, `browser open`, `ssh-session-attach`) work only in the caller's workspace: `--workspace` left out or `$CMUX_WORKSPACE_ID`, no `--window`. `--surface`, `--panel`, `--pane` follow the target rule.
- Leaving the workspace is blocked: `new-workspace`, `workspace create`, `new-window`, `move-tab-to-new-workspace`, `move-surface`, `move-workspace-to-window`, `join-pane`, `swap-pane`, `break-pane`, `ssh`, `ssh-tmux`, `mosh`, `mosh-tmux`, `tmux`, `local-tmux`, `local-zellij`, `vm`, `recover`, `restore-session`, `rpc`, `session move`, `vault … --open`, `tab-action --action move-to-new-workspace`, and `cmux <path>` (when cmux starts the command, also behind `timeout`/`env`/`sudo`). `tab-action --action new-…` and `browser open|open-split|new` count as opening a pane. This is a denylist: a future cmux verb that leaves the workspace passes until added. A new workspace opens outside the caller's workspace and its sidebar group, so only the user creates one.
- `$CMUX_*` means the four id variables: `CMUX_SURFACE_ID`, `CMUX_WORKSPACE_ID`, `CMUX_PANEL_ID`, `CMUX_TAB_ID`. `bash -lc "…"` and `eval …` are checked like `bash -c`.
- The verb's target flag is required. It, `--workspace` and `--window` (when given) must be a literal ref (`surface:12`), a `$CMUX_*` variable, or `${VAR:?}` / `${1:?}`, which makes bash stop when the value is empty. Plain `$W`, `$1`, `$(…)`, and empty values are blocked with a `[CMUX]` reason that shows the rewrite.
- Why: each bash call is a fresh shell, so a variable set in an earlier call is empty, and `cmux send --surface ""` types into the user's focused pane.
- Heredoc bodies are skipped before the check. Blocked: a heredoc with no end tag, a `cmux send` inside a heredoc body, and here-strings (`<<<`).

Rollback: delete `tool-guards.ts`, `lib/tool-guards.ts` and `lib/cmux-guard.ts`, then `npm run pi:sync-global`.

## Graphify-first guard (`graphify-first-guard.ts`)

Logic in `lib/graphify-first.ts`. Runs on every model.

- Guards the session's first text or file search: a `bash` command whose program word — judged per simple command, after splitting on `|`, `;`, `&&`, `||`, `&`, and newlines, with `$(…)`/backtick bodies parsed as commands, heredoc bodies and comments skipped — is `grep`/`egrep`/`fgrep`/`rg`/`ag`/`ack`/`find`/`fd` or `git grep`, plus the native `grep` and `find` tools. `read`, `ls`, pi-lens tools, pipe filters (a grep-family tool behind a `|` with no path operand), searches whose every path operand resolves outside the session cwd, and non-search bash pass. Path operands expand `~`, `$HOME`, `$TMPDIR` (only when pi itself has it set), and variables the same command line set once in a standalone assignment in the current shell (`F=$TMPDIR/run.log; until grep -q DONE "$F"; …`). A name set twice, with `+=`, by `for`/`read`/`unset`/`printf -v`, in a subshell (pipe stage, `&` job, `( … )`/`$( … )` body), as a command prefix, or to a value with whitespace stays unresolved and fails closed; `eval`, `source`, `.`, and an `IFS` change distrust every variable. Control flow is not tracked. `if`/`elif`/`while`/`until` are skipped like `do`/`then`, so the command behind them is judged. An unparseable command (unbalanced quotes) falls back to the raw word match, failing closed.
- While `graphify-out/graph.json` exists and no real graphify command has run this session, each such call is blocked with a `[GRAPHIFY-FIRST]` reason that redirects to `graphify query`.
- One real graphify use lifts the guard for the rest of the session: `graphify query|path|explain|add`, or any `graphify … --update`. `graphify --version`, `graphify --help`, `which graphify`, and `command -v graphify` do not lift it.
- Appending `# no-graphify` to a bash command is an explicit bypass; the reply declares the skip.
- The lift is stored as a `graphify-first-used` custom entry in the session, so a reload, resume, or compaction of the same session stays lifted; a new session whose branch has no entry re-arms, and an unreadable session counts as unused. A bash command that is not a string is blocked while the graph exists and is unused (fail closed).

Rollback: delete `graphify-first-guard.ts` and `lib/graphify-first.ts`, then `npm run pi:sync-global`.

## Degenerate output (`degenerate-output.ts`)

Logic in `lib/degenerate-output.ts`. Acts only when the session model's provider is `iqRouter`, whose serving stack produced garbage replies; other providers are never touched.

- Judged: final replies only (`stopReason` `stop`, no tool call). Errors, aborts, length stops, and replies with tool calls pass through.
- Garbage: a leaked chat-template marker (`<|im_start|>`, `<|im_end|>`, `<|endoftext|>`, `</parameter`, `<tool_call>`) outside backtick code, or a reply with no visible text.
- On garbage: the reply is replaced by `[Reply discarded: …]`, the original content is stored in a hidden `custom` entry (`degenerate-output`, never sent to the model), the user is warned, and one hidden retry message continues the run.
- At most one retry per run. State resets on `agent_settled`, because `agent_start` also fires on the retry's own continue. A second garbage reply in the run shows an error and stops.
- Cache skip: after a retry is scheduled, every `iqRouter` request carries a random `cache_salt` until the next assistant reply arrives, so the server recomputes the prompt instead of reusing a cached entry. An auto-compaction request in between gets one too. Whether iqRouter, vLLM, and LMCache honour the field is checked live: the retried reply's `usage.cacheRead` must be near 0.

Rollback: delete `degenerate-output.ts` and `lib/degenerate-output.ts`, then `npm run pi:sync-global`.

## Bash mutation detection

`lib/bash-mutations.ts` finds paths a `bash` command plausibly changed. It feeds `bash_mutations_disclosed`.

- Detected: `>`, `>>`, `2>`, `&>`, `sed -i`, `mv`, `git mv`, `cp` (destination only, including `-t DIR` and `--target-directory=DIR`; sources are only read), `rm`, `touch`, `tee`, `mkdir`, `ln`.
- Ignored: `/dev/*`, the system temp directory, tokens with shell metacharacters, options, and any command containing an unquoted heredoc (`<<`).
- Anything it does not recognize yields nothing. It misses some changes. It never blocks.

## Subagent delegation policy (`subagent-delegation-policy.ts`)

- Input matching "spawn a subagent for X and another for Y" is rewritten into two `Agent` calls with `generic-readonly`.
- Every turn gets a hidden delegation policy message. Main rules: delegate only when asked, use `generic-readonly` for research and `generic-worker` for edits, subagents inherit the parent model, research subagents use the research model from `.pi/SYSTEM.md`.

## Subagent rules injection (`subagent-rules-injection.ts`)

- Detects a subagent by the `<active_agent name="` tag in its system prompt.
- It injects `.pi/SYSTEM.md` and the root `AGENTS.md` once, each only if the prompt does not already contain its full text. Replace-mode subagents get both; append-mode subagents already carry them. Files are read from the subagent's session folder.
- Missing, unreadable or empty file: it does nothing and the subagent still starts.

## Skill import (`skill-import.ts`)

- `/skill-import <path> [--target skills|library]` is the one entry path for new skills, third-party or self-written. `/skill-import --reaudit <name>` re-audits an installed skill after an edit; `/skill-import --audit-all` audits every unrecorded skill in one dialog, and `--audit-all --only <name>[,<name>...]` restricts the batch to those skill names — several Pi sessions can audit disjoint subsets in parallel (a name the batch would not audit — absent, already verified, or unauditable — refuses up front). It never touches the network and never runs `git` or a file from the source.
- It installs into the repo named in `~/.pi/agent/skill-import.json` (`{"libraryRepo": "<abs path>"}`, per machine, never synced). No config, no UI, a busy agent, or a pending import: it refuses.
- It copies the source into a `$TMPDIR` staging folder (no `.git/`, no symlinks, at most 500 files and 10 MiB) and takes a tree hash over every file.
- During the audit turn the agent holds only `read, grep, find, ls`, so text inside the skill cannot run commands or write files. The saved tool list comes back when the run settles, on every reject, and on `session_start`.
- Verdict BLOCK, no verdict, or an aborted run rejects. PASS or REVIEW opens a yes/no dialog; chat text cannot approve. BLOCK never gets a ledger entry, so a blocked audit stays unaudited.
- `--reaudit` and `--audit-all` (with or without `--only`) run only inside the library repo or one of its git worktrees; a worktree writes its own `<cwd>/.pi/skill-audit/ledger.json`, so each checkout's git-tracked ledger is the one its skills verify against.
- On yes it re-checks the tree hash, copies the staged bytes, and writes the entry in `.pi/skill-audit/ledger.json` under an exclusive `ledger.json.lock` (a lock held by another writer is retried for 5 seconds; a lock still held after that refuses, naming the exact `rm <lock>` command for a normal terminal — the sandbox blocks removing it from Pi). Third-party skills go to `.pi/skill-library/` only; `.pi/skills/` takes only `source: "local"`.
- Its own `fs` writes bypass the tool guards by design: the dialog is the gate.
- A `pull` keeps local-only skill folders the ledger covers and the ledger itself (`scripts/sync-pi-config.md`).
- Refusals name their remedy: `name taken` points to the update flow below, a byte-different global copy (`differ in bytes`, or a stale `.pi/skills` mirror under its own ledger key) points to `npm run pi:sync-global`, and an empty source answer repeats what the prompt expects (a URL or `local`).
- The audit prompt prints the tree hash in eight space-separated groups of eight hex characters. Secret-scanning prompt hooks (for example a Claude `UserPromptSubmit` hook) block any contiguous 64-hex run, and a blocked audit turn ends with no verdict.

### Updating an installed library skill

`/skill-import <path>` refuses a name that is already installed; an update re-audits the new bytes in place:

1. Land the new bytes in the project copy (`.pi/skill-library/<name>/` or `.pi/skills/<name>/`) from a normal terminal or by copying a staging folder in. The gate blocks model edits to an audited skill between audits.
2. Run `npm run pi:sync-global` so the global mirror is byte-identical. `--reaudit` refuses while the copies differ.
3. Run `/skill-import --reaudit <name>` in an interactive Pi session in the library repo. The audit turn plus the human dialog writes the ledger entry.
4. Run `npm run pi:sync-global` again to push the updated ledger.
5. Restart running Pi sessions so they load the new skill and ledger.

## Skill audit gate (`skill-audit-gate.ts`)

Only skills with a ledger entry — same name, whole-folder tree hash, verdict PASS or REVIEW — reach the model. Logic in `lib/skill-audit-gate.ts`.

A `~/.pi/agent/skills/<name>` copy is the sync-push mirror of the library repo's `.pi/skills/<name>`: it verifies when the global ledger holds either a `global-skills:<name>` or a `project-skills:<name>` entry with its exact tree hash (one name, hash decides), and `--audit-all` never enumerates a copy that verifies.

Which ledger counts (review F2, M6): the project `.pi/skill-audit/ledger.json` only when the session cwd is the library repo named in `~/.pi/agent/skill-import.json` — realpath equality, or a git worktree of it (the worktree's `.git` file plus its gitdir's `commondir`, and the gitdir must sit under the library's `.git/worktrees/` with a `gitdir` back-pointer naming this checkout's `.git` — review 3 N4; any parse failure fails closed to the global ledger). Each checkout then verifies against its own git-tracked ledger. Every other cwd — and a missing, unreadable, invalid, or linked config (a symlink or a file with more than one hard link counts as missing, review 3 N7) — trusts only the global `~/.pi/agent/skill-audit/ledger.json`, which always covers global and package roots. Creating `.pi/skill-audit/` in any other repo changes nothing, and the gate refuses a ledger whose folder or file is a symlink, non-regular, has more than one hard link, or resolves outside its folder.

What is gated:

- The `<skills>` prompt list (`before_agent_start`): unverified skills are dropped, and so are loaded skills whose file is not one of the two classes the ledger can key and hash — a skill folder or a standalone root-level `.md` in a scanned root (settings `skills:` paths, git packages, `--skill`, `resources_discover`, and a root-level `.md` in an unscanned root all sit outside those classes and can never be audited where they sit); one notify per session lists them.
- `/skill:<name>` (`input`): resolved through `pi.getCommands()` to the loaded skill's own file — with the name cut at the first ASCII space, exactly as Pi cuts it — then verified; an unverified, outside, or unresolvable entry is refused before Pi expands the command, so its bytes never enter the context. A name no loaded skill holds passes through as text.
- `read`, `grep`, `find`, `ls`, `write`, `edit` and `bash`/`powershell` (`tool_call`): any path or command token inside an unverified skill folder is vetoed, across every root Pi scans — `.pi/skills`, `.pi/skill-library`, `~/.pi/agent/skills`, `~/.pi/agent/skill-library`, `.agents/skills` (project, ancestors, `~/.agents/skills`) and package skill dirs: a package's `pi.skills` manifest entries kept inside the package (the noheadroom layout declares `"headroom"`, the skill sits at `<pkg>/headroom/SKILL.md`) or its conventional `skills/` dir — the same rules Pi's own resolver applies, with a manifest that lists other resources suppressing the conventional dir, and an entry that escapes its package not trusted (review 3). A read of a root itself passes only while every child skill is verified; a root that holds `SKILL.md` itself is one skill and verifies as such; root-level non-skill files (e.g. `AGENTS.md`) pass as metadata, and a root-level `.md` Pi's own frontmatter parser would load — any spelling of the `---` fence, CR-only line ends included — but with no readable `name:` is blocked (it would load under the folder-name fallback).
- `grep` on a path above skill roots: every skill folder under every root below must verify (recursive grep would otherwise dump unaudited `SKILL.md` bytes); `ls` and `find` return names only and stay ungated there. Bash carries no ancestor-content check (review 2 M5): `git add .` and friends pass with unaudited skills present, and `rg` / `git grep` without a path are a residual below. Bash tokens under `npm/node_modules` that sit outside every root pass (package code the package-patch workflow and reviews need); tokens that are an ancestor of a package `skills/` root still verify for the grep tool.
- The whole `.pi/skill-audit/` folder — in any checkout, at any path: a worktree's or another repo's ledger is a trust store too, and the `write` tool runs outside the sandbox (review 3 N3) — plus `~/.pi/agent/skill-audit/` and `~/.pi/agent/skill-import.json` (the config decides which ledger counts — rewriting `libraryRepo` could promote a forged one): `write`, `edit` and bash tokens reaching them are vetoed (case-insensitively on macOS), only `/skill-import` writes there, and ledger writes take an exclusive `ledger.json.lock` (a second writer is retried for 5 seconds, then refused with the exact `rm` command for a normal terminal). Reading the ledger is allowed — git needs it, and a single `git add|diff|status|log|show` or `cat` command with no shell metacharacters may name the ledger folder (review 2 L2); anything compound or redirected stays refused, and `--output`/`-o` is refused outright (review 3 N6: `--format` controls the bytes git would write). The `.pi/subagent-schedules/` folder at any depth under cwd is vetoed the same way (review 4 B2): pi-subagents re-arms those files on every session start and fires them from its own timer, so a model-written job file must never land. The library repo's `.git/` folder (realpath, case-insensitively on macOS) is vetoed too (review 4 F3): the unsandboxed write tool could otherwise forge a worktree registration that the ledger-selection check would trust.
- Subagent spawns — the pi-subagents `Agent` and `SubagentWorkflow` tools: at spawn time the gate loads agent definitions with pi-subagents' own `loadCustomAgents(ctx.cwd)`. The module is found once, at the first `session_start`, through the registered Agent tool's `sourceInfo` (the package Pi actually loaded — a cwd-derived `.pi/npm` path is never imported, that ground is model-writable), imported once and cached for the process lifetime; a missing Agent tool, module or export, an import failure, or a loader throw blocks every spawn (fail closed, review 3 N1). It refuses when ANY loaded definition would start a child outside the gate — `skills:` in any list form preloads SKILL.md bytes straight into the child prompt (a path no extension hook sees), or `extensions`/`inherit_extensions` resolved to `false` or an allowlist without the gate, or `exclude_extensions` naming it, while skills still load; `skills: false` and `isolated: true` load no skills and stay allowed. This covers bash-written files, package agent dirs, string and alias spellings, because it reads the loader's parsed values. The loader's `package-resources` state (project trust, package scan cache) lives in the gate's own module instance, so the check primes it before every spawn — trust on (a superset, so it fails closed) and the scan cache dropped (review 4 B1); a missing module or export, or an import failure, blocks every spawn. Agent calls carrying a `schedule` argument are refused outright (review 3 N5): the job would fire later from pi-subagents' own timer, against definitions reloaded without any tool call. While pi-subagents scheduling is enabled, every `Agent`/`SubagentWorkflow` call is refused with a reason naming the setting (review 4 B2) — the jobs under `.pi/subagent-schedules/` are re-armed on every session start and fire from the timer with no tool call this gate could see. The effective `schedulingEnabled` is read the way pi-subagents reads it (`.pi/subagents.json` overriding `subagents.json` in the agent dir, only boolean `false` turns it off; an unreadable or malformed file blocks, fail closed). The setting is per machine: `subagents.json` is excluded from both config-sync directions, so this repo's `"schedulingEnabled": false` in `.pi/subagents.json` disables scheduling only inside this repo — the global `~/.pi/agent/subagents.json` needs `"schedulingEnabled": false` set once per machine, and until it is, every `Agent`/`SubagentWorkflow` call in any other repo is blocked (fail closed). A human-typed `@mention` does not go through these tools (pi-subagents dispatches it directly) and stays a residual. The write/edit veto on agent definition files stays as an early warning: a resulting file that would drop the gate while skills load is refused before it lands.

Fail-closed rules: a missing, unreadable or corrupt ledger blocks the skills it verifies, with a session error naming the file, the blocked scope, and the remedy — `skills under ~/.pi/agent and ~/.agents` with `npm run pi:sync-global` from the library repo for the global ledger, `every project skill` with git checkout or `/skill-import --audit-all` for the project one. Any byte change in a skill folder (re-hash through an mtime+size cache) makes it unaudited; so does a package version change (`package:<name>@<version>` keys). The one exception is a `.DS_Store` file inside a skill folder: Finder writes it into any folder it previews, so the tree hash, staging and install copies all skip it (a directory with that name still counts) — and because those bytes were never audited, reads, writes and bash tokens naming such a file are vetoed. An internal error drops every skill or blocks the call. There is no bypass flag or env var, and deleting the ledger fail-closes to all-blocked. During a `/skill-import` audit turn the read-only tools are exempt — the turn is registered by `/skill-import` for that one session and that exact prompt, never granted from prompt text; the exemption ends when the run settles, aborts or is rejected, and a child session never inherits it.

How a skill gets in: `/skill-import <path>` (new), `/skill-import --reaudit <name>` (after an edit), `/skill-import --audit-all` (bootstrap, optionally `--only <names>`) — the last two run only inside the library repo or one of its git worktrees, writing the checkout's own ledger. The human dialog is the trust anchor.

Not covered:

- Claude Code sessions: no Pi extension runs there, so `~/.claude/skills` symlinks stay unaudited.
- Bash env-var or `cd`-chain indirection (`X=.pi/skills/b; cat $X/SKILL.md`, `cd .pi && ln -s /tmp/f skill-audit`): the token check resolves every token against the session cwd and misses these; the `read` tool still blocks the file, and a swapped audit folder fails closed in the ledger loader.
- Git history and working-tree search from bash (`git show`, `git log -p`, `git grep` over old revisions, and — after the bash ancestor check was dropped — `rg -uu` / `git grep` with no path) can print an unaudited skill's bytes; no token resolves into a skill root, and the grep tool keeps the ancestor rule.
- Renaming `.pi` aside (`mv .pi .px`): denied by the per-session seatbelt `.pi`-entry rule on macOS — every `.pi` entry at any depth under the session cwd, so a parent-checkout session cannot swap a nested worktree's `.pi` either (review 4 F1) — and the renamed folder never resolves as the audit folder; but on Linux no seatbelt rule exists, so the token rule and the fail-closed ledger loader are the remaining layers there.
- The audit-folder seatbelt denies are rendered per session from the session's real cwd (review 3 N2): every `.pi` entry at any depth under cwd (review 4 F1), any `.pi/skill-audit` or `.pi/subagent-schedules` folder or content at any depth under cwd (review 4 B2), `<agentDir>/skill-audit`, and `<agentDir>/skill-import.json` — write and link denies in bracket character classes only (no inline flags, anchors included: every letter case of the cwd and agent dir matches, review 4 F2; unverified against the Seatbelt engine). A static profile rule would match every `.pi` on the machine and break temp fixtures, `git clone` and `git worktree add` inside sandboxed bash. They are rendered and pinned by unit tests (`test/nono-profile.test.ts`, `nono profile validate` passes); a live nested-sandbox check could not run inside the Pi sandbox and is still pending. On Linux the denies are dropped: Landlock cannot express a write-only deny, and nono refuses deny-within-grant — the gate's own token rule still blocks writes.
- The `write`/`edit` tools can edit extension source itself — including this gate and the guards. Only the config write guard covers extension files, by asking first (see its section); blocking them outright stayed out of scope for this spec (the running process keeps its loaded code, and a sync push is a human step).
- `npx skills add` typed by a human in a terminal: outside Pi; its result is blocked at load time only.
- The in-session audit can be prompt-injected into a fake verdict; the dialog (verdict, tree hash, flagged scripts, source) is the control.

## Not covered here

Known gaps of the security guard:

- Shell matching is a speed bump, not a boundary: obfuscated commands such as `$(printf ...)` pass. The path check and the git hook are the enforcing layers.
- The nono sandbox applies only to pi's bash. On macOS it denies every `.env*` path; on Linux a plain `.env*` in a granted folder stays readable (Landlock), so the server relocates them. Claude Code has no pi sandbox.
- `.env` reads that pass the shell check: recursive readers (`grep -r KEY .`, `rg -uu`, `tar`, `cp -r`, `find -exec` without a name pattern), interpreters (`node -e`, `php -r`, `python -c`), names built from variables (`f=.e; cat ${f}nv`), nested braces, zsh grouping and glob qualifiers (`(.e)nv`, `*env(D)`; Claude Code runs commands in zsh), dotglob switches (`shopt -s dotglob`, `GLOBIGNORE`, `setopt globdots`), and PowerShell `*` on Windows, which matches dotfiles.
- Listing-only commands that are blocked: `ls -a .*`, `du -sh .[!.]*`, `find . -name '*'`, `find . -name '*.*'`. Name the files instead.
- After a wrapper every word counts as a command, so a search whose last word is a dump command is blocked, for example `git ls-files | xargs grep -l env` or `timeout 30 grep -c set`. A search for `debug:dotenv` is blocked anywhere.
- Heredoc bodies are checked as commands, so a heredoc whose text names a dump command or a dotfile glob is blocked. Write files with the write tool.
- Check time: the 40 shapes in the sweep (`docs/plans/guard-linear-checks/reports/sweep.ts`, local only) run in linear time, a ~1 MB command in under 0.7 s. A shape the sweep misses can still be slow. In Claude Code the 25 s alarm then blocks the call; in pi the session waits until the check finishes.
- A Claude guard hook without the alarm wrapper is cancelled at its `timeout` (30 s), and Claude allows the call. `check-install.ts` reports it as `warn`.
- A repo's `.claude/settings.json` with `"disableAllHooks": true` turns off the Claude guard there. Read an untrusted repo's settings before you trust the folder.
- A repo with its own `core.hooksPath` (husky, lefthook) skips the global git hook. `git commit --no-verify` typed by a human skips it too.
- While the global `core.hooksPath` is set, repo hooks under names without a wrapper (for example `push-to-checkout`, `reference-transaction`) do not run.
- Installers that use `git rev-parse --git-path hooks` write into the global folder, and `pre-commit install` refuses to run. graphify 0.9.102 and later are the exception: they refuse an out-of-repo hooks path and write `.git/hooks/`. A human runs them as `GIT_CONFIG_GLOBAL=/dev/null <installer>` (`scripts/sync-pi-config.md`); agents are blocked from that prefix.
- Raw edits of `~/.gitconfig` (`sed`, `>`, an editor), shell aliases, `sudo`, and git run by `npm` or `make` scripts are not blocked. `node ~/.pi/agent/security/check-install.ts` reports a removed hook path afterwards.
- A search for a word that starts with `GIT_CONFIG_GLOBAL=` is blocked; search without the `=`.
- Staged changes to tracked `.env.<other>` files are blocked.
- Binary staged files are not scanned.
- Extension `/commands` are not prompt-scanned: PI runs them before `input`.
- The agent guard does not scan commits; the git hook does.
- PI-only guards (gates, scope guard, bash sandbox) do not exist for Claude.
- The legacy Claude hooks were removed after a side-by-side check. Two stay, because nothing replaces them: `scan-secrets.sh` (BIP39 seed phrases in Claude prompts) and `prompt-injection-defender.sh` (injection warnings on tool output).
- A `git push` whose branch is built at run time (`$(...)`, `$VAR`, backticks) is blocked; type the branch name.
- Code review is not automatic: the `code-review` skill runs only when invoked. In pi, `review_ran` warns when an armed plan is finished without a review file.
- No injection warning on tool results yet.
- A Claude `UserPromptSubmit` hook that blocks a prompt shows up through claude-bridge as a silent 0-token turn, not as a hook error (upstream pi/claude-bridge issue).
- `init-project` and `add-coding-standard` check the install with `check-install.ts` but never install it; the user runs the commands. Details: [security-guard-repo-setup.md](security-guard-repo-setup.md).

## Tests

Each behavior above is pinned by a test. Change a guard only together with its test.

- `test/gates.test.ts`
- `test/read-boundary-guard.test.ts`
- `test/write-boundary-guard.test.ts`
- `test/protected-config.test.ts`
- `test/config-write-guard.test.ts`
- `test/spec-scope.test.ts`
- `test/subagent-delegation-policy.test.ts`
- `test/security-guard.test.ts`
- `test/security-parity.test.ts`
- `test/security-git-hook.test.ts`
- `test/security-check-install.test.ts`
- `test/guard-check-skill-text.test.ts`
- `test/sync-pi-config.test.ts` (file modes and the policy check before push)
- `test/sandbox-bash.test.ts`
- `test/tool-guards.test.ts`
- `test/degenerate-output.test.ts`
- `test/sandbox-bash.integration.test.ts` (real `nono`; skips with `SKIPPED:` when `nono` is missing or it runs inside the sandbox)
- `test/nono-profile.test.ts`
- `test/skill-audit-gate.test.ts`
- `test/skill-import.test.ts`
- `test/agent-skills-preload.test.ts`
- `test/docker-policy.test.ts`
