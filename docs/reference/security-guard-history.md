# Security guard: what was built, decided, and verified

The full record of the machine-wide security guard work (2026-10-08). How the guard works is in [gates-and-guards.md](gates-and-guards.md); repo setup and installers are in [security-guard-repo-setup.md](security-guard-repo-setup.md); install and undo commands are in [`scripts/sync-pi-config.md`](../../scripts/sync-pi-config.md). This page is the history: what changed, why, and how it was proven.

## Summary

One policy now protects PI, Claude Code, and every git commit on this machine:

- Agents (PI and Claude) cannot read or write `.env` files or credential paths, run dangerous shell commands, push to protected branches, or skip or switch off the git hooks.
- Prompts with secrets are dropped before they reach a model.
- Every commit, by agents or humans, is scanned for secrets and staged `.env` files.
- `init-project` and `add-coding-standard` check that the guard is installed.

## Commits

| Commit | What |
| --- | --- |
| `8e07d2d` | Global security guard: policy, evaluator, PI extension, Claude hook CLI, git hook dispatcher, global ignore file, mode-keeping sync with a policy check, code-review lens rules, docs. `.pi/bin/fd` and `rg` tracked as executable. |
| `433ce0a` | Gaps found against the legacy Claude hooks: pipe-to-shell across pipes, exfil via rsync/scp/sftp/socat/telnet, push targets built at run time, `~<user>` homes as `rm` targets. |
| `edef56d` | Reference doc on repo setup with the global guard. |
| `c696c24` | Bypass fixes (hiding or dropping the git config, `sh -c` wrappers), `check-install.ts`, skill and graphify instructions, this record. |
| `de1d2e6` | Env guard hardening: shell `.env` check by expanded word (quotes, braces, unquoted globs, `find` patterns), env-dump block, regex searches with `\.env` allowed in bash. |

## Components

| File (synced to `~/.pi/agent/…`) | Role |
| --- | --- |
| `.pi/security/policy.ts` | All rules as data: `.env` and credential paths, protected branches, `rm` targets, command regexes, 11 secret patterns (9 block, 2 warn), and the BIP39 seed-phrase rule (block in prompts, warn in commits; word list `bip39-english.txt`, added 2026-12-18). |
| `.pi/security/guard-core.ts` | Evaluator run by plain `node` (pure until 2026-12-18; now it reads the seed-phrase word list): tool calls, shell splitting, git push/commit/config analysis, `-c` re-check (depth 3), `scanText`, `checkPolicy`. |
| `.pi/extensions/security-guard.ts` | PI adapter: blocks tool calls, drops prompts with secrets; blocks everything and drops every prompt when the core cannot load. |
| `.pi/security/guard-cli.ts` | Claude hook adapter (blocks only with exit 2) and the git `pre-commit` scan (lockfiles skipped, 5 MB limit). |
| `.pi/security/git-hooks/` | `dispatch` plus 14 wrappers; runs the scan, then hands every hook to the repo's own `.git/hooks/<name>`. |
| `.pi/security/gitignore-global` | Ignores `.env` and `.env.*` except the six example names. |
| `.pi/security/check-install.ts` | Read-only install check; exit 0 installed, 1 missing. |
| `scripts/sync-pi-config.ts` | Push keeps file modes and refuses a policy that does not load. |

## Installed on this machine

Done 2026-10-08, by the user and, on the user's explicit request, by the agent:

- `git config --global core.hooksPath ~/.pi/agent/security/git-hooks` and `core.excludesFile ~/.pi/agent/security/gitignore-global` (both were empty before).
- `~/.claude/settings.json`: a `PreToolUse` entry (matcher `*`) and a `UserPromptSubmit` entry running `node "$HOME/.pi/agent/security/guard-cli.ts" || exit 2`, `timeout: 30`. Edited by a script that changed only the `hooks` arrays and never printed the file. Since the linear-checks plan, both commands run under `/usr/bin/perl -e 'alarm shift; exec @ARGV' 25 …` (edited by hand).
- Legacy Claude hooks removed after a side-by-side check: `scan-commit.sh`, `block-env-files.sh`, and the five inline Bash hooks (push to main, exfil, permission flags, pipe-to-shell, `rm`). Kept: `scan-secrets.sh` (BIP39 seed phrases) and `prompt-injection-defender.sh` (no replacement yet).
- Backups: `~/.claude/settings.json.bak-2026-10-08` (before the new hook) and `~/.claude/settings.json.bak-2026-10-08-before-legacy-removal`. Both hold the full settings, including the OTEL header; delete them once Claude has run a day without problems.

Undo: `git config --global --unset core.hooksPath`, `git config --global --unset core.excludesFile`, and restore a settings backup.

## Decisions

### Global security parity (spec `global-security-parity`)

Grills 1 and 2 were answered by an agent (their reports were lost); grill 3 was answered by the orchestrator for the user (human override). The user then confirmed or changed the key answers.

| Decision | Choice | Why |
| --- | --- | --- |
| Where the rules live | One `policy.ts`, one pure evaluator, thin adapters | One rule changes in one place for every tool |
| Git hook approach | Global `core.hooksPath` with a dispatcher that chains repo hooks | Covers every repo and human commits without per-repo setup |
| Who writes global config | The human runs documented commands; sync never writes git config or Claude settings | Separation of duties |
| Hex-64 and `key = value` patterns | Warn, not block | Docker digests and config reads look the same |
| Protected branches | `main`, `master`, `production`, `release/*`; `--force-with-lease` allowed | User decision |
| Secret in a prompt | Drop it (`handled`) with the pattern name and "If this was a real key, rotate it now." | Never send a secret to a provider |
| Guard fails to load | PI blocks every tool call and drops every prompt; fix from a shell | Fail closed (user confirmed) |
| Claude hook timeout | `timeout: 30`, 1M-char cap on scanned text, block only with exit 2; later a 25 s `alarm` wrapper (linear-checks plan) | A timed-out hook lets the call through; JSON output that fails validation does too |
| Claude hook location | `~/.claude/settings.json` by hand, no sudo managed settings | User decision; a repo's `disableAllHooks` is an accepted gap |
| Sync check | Push refuses a policy that does not load and writes nothing | One broken file would block PI, Claude, and every commit |
| BIP39 and lockfile warning | Cut; BIP39 added 2026-12-18 (lockfile warning stays cut) | No requirement then; once Pi's bridge ran no Claude hooks, nothing blocked a bare seed phrase in a Pi prompt (entry below) |
| `rm` rule | Only `/`, `~`, `$HOME`, `~<user>`, and their direct children, all flag forms | The legacy rule blocked normal deletes and missed `rm -r -f /` |
| Legacy hooks | Removed after a 99-case side-by-side diff showed nothing real lost | Duplication; legacy `--dangerously-skip-permissions` hook never worked |
| Push target built at run time | Blocked (`$(…)`, `$VAR`, backticks) | Cannot be checked, so it fails closed |

### Repo setup (spec `guard-repo-setup`)

Grill answered by the orchestrator for the user (human override); the user approved the plan.

| Decision | Choice | Why |
| --- | --- | --- |
| Hiding `~/.gitconfig` | Block any `GIT_CONFIG_GLOBAL=` word; `HOME=`, `unset HOME`, `env -i`/`-u HOME` with git | Verified bypass: the commit scan was skipped |
| Dropping the hook path | Block `--remove-section`/`--rename-section core` and `include.path`/`includeIf` writes | Permanent off switch, same class as `--unset core.hooksPath` |
| Wrapped commands | Re-check `sh`/`bash`/`zsh`/`dash -c` text, 3 levels; deeper is blocked | Every git rule was skipped one wrapper deep |
| Install check | Separate read-only `check-install.ts` | Testable; keeps the Claude hook path small; settings content stays out of agent context |
| No Claude settings file | `skip`, not `missing` | A check that always fails gets ignored |
| Repo warning | Only a local `core.hooksPath` | The real bypass; no guessing from husky or lefthook file names |
| Installer command | `GIT_CONFIG_GLOBAL=/dev/null <installer>`, run by a human | Works for graphify and pre-commit; the old env-prefix form fails for pre-commit |

### Env guard hardening (plan `env-guard-hardening`)

Grill answered by the orchestrator for the user (human override); the user approved the decisions and the plan.

| Decision | Choice | Why |
| --- | --- | --- |
| Quoted glob characters | Only unquoted `*?[{` count | `jq '.[]'` and quoted regexes are daily use; the shell does not expand quoted globs |
| Command after a wrapper | Every later word counts; no option table per wrapper | Tables drift and miss silently; a rare blocked search can be reworded |
| `printenv NAME` | Allowed; only a bare `printenv` is blocked | `echo $NAME` reads the same value and stays allowed; bulk dumps are the risk |
| Bounded work | Linear `find` glob matcher; brace results counted before any word is built (cap 64); dump helpers scan from an index and stop at the first non-option word | A backtracking regex took over 20 s, recursion crashed the process, and building choices before the cap ran out of memory; a Claude hook that times out allows the call, and a crash in pi ends the session |
| `docker inspect` | Allowed only with literal text and `{{.Field.Path}}` or `{{json .Field.Path}}` actions, no Config/Env | `{{.}}`, `{{$}}`, `{{.Config}}`, and `{{index . "Config"}}` print the environment |
| Review fixes | Reserved words (`then`, `do`, `{`) before a command; docker global options; letter-range braces; `=` inside `[...]`; redirect with no space; `/proc/<any path>/environ`; PowerShell backtick escape and `\` separator; `\.env` in file-name filters stays blocked | A fresh-context review reproduced each form reading the file or the environment in bash or zsh |
| Second review fixes | Every piece of a word around `<`/`>` is checked (`cat .e*>&2`); `function NAME { … }` bodies | The first redirect fix kept only the text after the redirect; a second review caught it |
| zsh syntax, dotglob, heredocs, PowerShell on Windows | Documented as known limits | Deliberate evasion or rare; parsing them adds a second grammar to a speed bump |

### Linear-time checks (plan `guard-linear-checks`)

Grill answered by the orchestrator for the user (human override); the user approved the decisions and the plan.

| Decision | Choice | Why |
| --- | --- | --- |
| Slow checks in Claude | A 25 s `/usr/bin/perl` alarm on both guard hooks; `\|\| exit 2` turns the kill into a block | A sweep missed five slow shapes; only a time limit covers the shapes nobody has found. macOS only |
| Slow checks in pi | Make every known slow path linear: credential regex, `rmDecision`, `hidesHome`, dump helpers, the two `commandRules` regexes | pi runs the check in process and cannot stop it, so a slow check freezes the session |
| Same decisions | Old-versus-new comparison on 200 000 random commands, the policy regexes on 200 000 random strings, and every sequence of up to 6 pipe-to-shell tokens (1.1 M strings); 0 mismatches, plus corner rows | Each rewrite is a one-pass rule whose correctness rests on a subset argument. A review found a multi-line `curl -o … -o⏎/tmp && bash` that random strings never built; the enumeration shows 117 such mismatches without the fix |
| Per-word regexes | Lookahead forms for `-[a-z]*X[a-z]*` (`sh -c`, `env -i`, `rmFlag`) and a loop for trailing `/` | Each was quadratic on one long word; review and sweep found them after the first fixes |
| Missing time limit | `check-install.ts` warns, not fails, unless the command has `alarm` and ends in `\|\| exit 2` | A guarantee nobody checks silently disappears; without `\|\| exit 2` the alarm's exit 142 does not block; `warn` keeps other repos' installs working |
| 1 MB test rows | pi adapter test only | Both adapters share the core; a second run re-times the same function |

## Verification evidence

- Tests: 708 before the work, 1090 after (51 files), all green; typecheck clean; smoke green against a temp sync.
- Parity: every shared case gives the same answer through the PI extension and the real `node guard-cli.ts`.
- Manual checklist (parity spec), 6 of 6: PI and Claude blocked `.env` reads; a commit with a fake key was rejected; repo `pre-commit`/`post-commit` hooks still ran; Claude settings unchanged; undo turned the hook off.
- Legacy diff: 99 cases; after the four fixes only 7 accepted differences remained (4 legacy false positives, 3 intended `rm` narrowings).
- Live, with only the new hook: 7 dangerous Bash commands blocked, the control ran, nothing leaked, nothing pushed; a prompt with a fake key never reached the model.
- Repo setup: `pre-commit install` refuses while `core.hooksPath` is set and installs with the prefix (pre-commit 4.6.2); `graphify hook install` with the prefix writes into `.git/hooks/` and leaves the global wrappers unchanged; after the sync, PI and Claude both blocked `GIT_CONFIG_GLOBAL=/dev/null git commit` with 0 commits created; `check-install.ts` prints six `ok` lines here and two `missing` lines with an empty global config.
- Env guard hardening: 1224 tests before, 1452 after (58 files), all green; typecheck and smoke green; two fresh-context reviews (10 + 2 findings, all fixed with test rows). After the sync, a fresh pi session and a fresh Claude Code session both blocked `printenv` with the env-dump reason and ran `grep -rn "process\.env" src`.

## Incidents

- Mode-keeping push made `~/.pi/agent/bin/fd` and `rg` non-executable, because git tracked them as `100644`. Fixed by restoring the exec bit and tracking both as `100755`, with a test.
- The second sync shipped an unrelated, uncommitted `gates.ts` change; it was the user's own work.

## Known gaps

Listed with reasons in [gates-and-guards.md](gates-and-guards.md#not-covered-here). The main ones: shell matching is a speed bump (`$(…)`, aliases, `sudo`, scripts run by `npm`/`make`, raw edits of `~/.gitconfig`); a Claude hook that times out allows the call; a repo's `disableAllHooks` or own `core.hooksPath` skips the guard there; agents cannot install repo hooks.

## Open items

- Delete the two `~/.claude/settings.json` backups after a day of normal use.
- Load `init-project` once in an interactive session and confirm Step 1 reports the guard check (in print mode the report was hidden by a gates correction).
- Restart agent sessions that started before a sync; they run the old guard.
- Follow-ups: injection warning on tool output (then `prompt-injection-defender.sh` can go). The BIP39 check landed on 2026-12-18; `scan-secrets.sh` can go once the synced policy runs on the machine.

## Working documents (local only)

`docs/specs/` is gitignored, so these stay on this machine:

- `docs/specs/global-security-parity/`: `spec-global-security-parity.md` (+ `.html`), `research-global-security-parity.md`, `grill-summary-4.md`, `reports/manual-checklist.md`, `reports/legacy-hook-diff.md`.
- `docs/specs/guard-repo-setup/`: `spec-guard-repo-setup.md` (+ `.html`), `research-guard-repo-setup.md`, `grill-summary-1.md`.
- `docs/plans/env-guard-hardening/`: `plan-env-guard-hardening.md` (+ `.html`), `grill-summary-1.md`, `reports/` (grill rounds).

## 2026-12-03: stash rule and splitter upgrades (PR #44)

- What: a new rule blocks bare `git stash pop|apply|drop|clear` without a `stash@{N}` or commit-id ref; `git stash clear` has no ref form and is always blocked. The shared splitter now reads `#` comments, backslash-newline continuations and every git word, so a comment or a line break no longer hides a force push or `--no-verify`.
- Why: a bare stash verb takes `stash@{0}`, which after a failed `git stash push` is often someone else's work; split shapes slipped past the git rules.
- Verified: rows in `test/security-guard.test.ts` and `test/fixtures/security/cases.ts`; one policy for the Pi extension, the Claude hook and the git hooks.

## 2026-12-02: one verdict for bridged tools

- Superseded on 2026-12-17: Pi's bridge runs no Claude Code hooks, and the records described here are deleted.

- What: pi's guard records every bridged tool call it judged — allow or deny — as `<agent dir>/state/guard-judged/<tool call id>` with content `{"tool":"<pi tool name>"}`. The Claude Code hook polls for that record for up to 1.5 s, unlinks it on a match, and skips its own check only then. Records older than 10 minutes are pruned when the guard loads. The global sync excludes `state`, so a push cannot delete or block on live records.
- Why: a forbidden bridged call was blocked twice. Pi's deny is a tool error the model can react to, but the hook's exit 2 ended the whole bridge turn, so the human had to type "continue".
- Rejected first design: a process-wide `PI_SECURITY_GUARD=1` env marker. It leaked to `isolated: true` subagents, which load no extensions, so they earned a skip without pi's guard.
- Verified: hook and extension cases in `test/security-parity.test.ts` (record present, missing, mismatched, late, unsafe id, both verdicts) and `test/sync-pi-config.test.ts` (push keeps a target-only record).
- Live check, to run after the sync: after `npm run pi:sync-global`, make a forbidden bridged call in a fresh Claude Code session and confirm it is denied once (a tool error the model can react to) without the hook's exit 2 ending the turn.
- Accepted risks: an unsandboxed isolated subagent could forge a record by reading the `tool_use_id` from Claude Code's transcript, but the same process can already overwrite the hook itself; isolated bridged subagents wait 1.5 s per tool call.

## 2026-12-17: Pi's bridge runs no Claude Code hooks

- What: the local patch `disable-user-hooks.patch` sets `disableAllHooks: true` in pi-claude-bridge's provider query settings (the isolated-summary query already runs with `--safe-mode`, which drops hooks). The judged-call records, their sweep and the hook's record lookup are deleted. `guard-cli.ts` judges every call it receives and serves plain Claude Code sessions. The sync keeps excluding `state`, because machines still hold leftover files there.
- Why: two judges for one call, a hook deny ended the whole bridge turn, and the record handshake added a wait (up to 1.5 s per call) and a forgery surface. The two adapters' rules are unchanged. `scan-secrets.sh` (BIP39 seed phrases in prompts) and `prompt-injection-defender.sh` no longer run in Pi's bridge turns, and Pi's guard had no bare seed-phrase rule, so such a prompt reached a bridge model (closed on 2026-12-18, entry below).
- Verified: `test/security-parity.test.ts` (Pi's guard writes no state file for a bridge-model call; the hook denies a bridged name without a record lookup or a wait) and `test/package-patches.test.ts` (the patch applies, sets the flag on the provider query only, carries a Purpose and a Reviewed-Version).
- Live check, to run after the human's sync and `npm run pi:package-patches -- apply`: a refused bash call in a bridge-model subagent returns a tool error and the subagent continues.
- The spawn guard now refuses a call that sets `isolated` (any truthy value) on the Agent tool and programmatic routes, the routes that carry the flag (owner's decision from 14 days of data: 1,133 `Agent` calls, none isolated), because such an agent runs with no guard and no sandbox and the Claude hook no longer covered it on bridge models. Open: an agent definition that sets the flag itself (checked only for role-prompt roles).

## 2026-12-18: the guard blocks a bare seed phrase in a prompt

- What: a new policy rule, `seedPhrase` in `policy.ts`, with the BIP39 English word list as data in `.pi/security/bip39-english.txt` (2,048 words, the upstream `bip-0039/english.txt`, sha256 starting `2f5eed53 a4727b4b` (`shasum -a 256` to check)). A hit is 12 whitespace-separated tokens in a row, each a list word in any letter case, with at least 11 distinct words among them. `scanText` takes a scope: prompts (Pi's input handler, the Claude `UserPromptSubmit` hook, and the default) block; the git commit scan (`guard-cli.ts pre-commit`) only warns.
- Why: since Pi's bridge runs no Claude Code hooks (entry above), the human's `scan-secrets.sh` no longer ran for Pi on Claude models, and the policy matched only the `seed_phrase = <value>` form. The rule ports that hook's rule (runs of list words separated only by whitespace) and adds the distinct-word floor, because a dictated sentence of 13 list words in a row would hit a plain run rule.
- Why commits only warn: a committed word list or test fixture is plain list words; a block would stop every commit that touches one, including the commit that ships the list.
- Fails closed: a missing or malformed word list makes every scan throw (prompt dropped, commit refused), and `checkPolicy` loads the list, so the sync push refuses it.
- Known gaps: punctuation touching a word (numbered lists, bullets, commas, JSON arrays, and a period or quote right after a 12-word phrase), invisible characters such as a zero-width space, more than one repeated word in a 12-word phrase, a phrase split over two prompts, other BIP39 languages. Listed in [gates-and-guards.md](gates-and-guards.md). Numbered and bulleted lists, sentence punctuation and quotes were closed the same day (next entry).
- Verified: `test/security-seed-phrase.test.ts` (hits by length, separator and case; non-hits for 11 words, a broken run, punctuation, the dictated sentence, repeats; commit scope warns; the message never echoes the phrase; linear time on a 1M-character text; fail closed on a missing, short or repeating list), the shared prompt cases in `test/fixtures/security/cases.ts` (Pi and the Claude hook both drop the phrase), `test/security-git-hook.test.ts` (a staged word list and phrase commit with a warning; a missing list fails the commit), and `test/sync-pi-config.test.ts` (push refuses a policy whose list is missing).

## 2026-12-18: the seed-phrase rule reads through sentence punctuation, quotes and list markers

- What: `hasWordRun` in `guard-core.ts` treats three token shapes the first version broke on. A list marker (one or two digits followed by `.` or `)`, leading zeros allowed, or `-`, `*`, `•`) is skipped: it neither counts nor breaks the run. Opening quotes before a word are stripped and start a fresh run with that word. Sentence punctuation and closing quotes after a word (`.`, `!`, `?`, straight, curly and German quotes) are stripped; the word counts and the run ends after it. Any other character touching a word still breaks the run. The character sets are data in `policy.ts` next to the other rule fields (`openingQuotes`, `closingMarks`, `bulletMarkers`, `numberMarkerEnds`, `numberMarkerDigits`, `numberMarkerMaxDigits`).
- Why: the first version's own report listed these shapes as gaps: a phrase pasted as a numbered or bulleted list, or written with a period or inside quotes, reached the model. The human approved closing them on 2026-12-18.
- Why markers are skipped but punctuation ends the run: skipping a period would join two sentences of six list words into one hit; ending the run at it keeps prose split where it was. A number with more than two digits stays a break, so a year or version at a sentence end cannot join two runs.
- Measured before shipping: the same two hits before and after (the word list file, and a local report's example list of twelve common English words) over the repository's tracked text (823 files), the local plans, specs and research notes (639) and 11,093 Pi session prompts (each text scanned whole in prompt scope); the longest new run in prose is the quoted dictated sentence in the test fixtures (13 list words, 9 distinct).
- Known gaps now: commas, colons, semicolons, brackets and other characters touching a word, a marker glued to its word (`1.word`), three-digit list numbers, a period or quote after an inner word of the phrase (the run splits there), a list whose every item ends with a period, invisible non-whitespace characters, more than one repeated word, a phrase split over two prompts, other BIP39 languages. Listed in [gates-and-guards.md](gates-and-guards.md).
- Verified: `test/security-seed-phrase.test.ts` (hits after `.`, `!`, `?`, `...`, `?!`, inside five quote styles, as numbered lists with `.` and `)` markers one per line and on one line, as a 24-item list, as bullets `-`, `*`, `•`, with a period after the last item, under a header line; non-hits for a period, `!`, `?`, comma, colon or semicolon after the sixth word, 11 words with a period, the dictated sentence with a period or in quotes, glued markers, markers without words, a three-digit number between two runs, a numbered list of prose lines, an opening quote mid-run; the block message echoes no word pair or list item; linear time on near-limit texts of markers and of words each ending in a period, and on one huge quote or digit token).
