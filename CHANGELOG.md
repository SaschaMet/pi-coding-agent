# Changelog

Notable changes to this repository, newest first. Every PR adds one entry under the date it merged.

## 2026-12-19
- #167 — sync push deletes extension leftovers the repository deleted. A push now deletes a global file inside an extension directory only when git history shows this branch tracked and deleted that exact path and the working tree still holds that directory; one bounded git log call, and any failure keeps everything as before.
- #166 — SYSTEM.md: step 0 walks the impact map and writes the map file. The Clarify step takes the agent's draft impact map and walks the open nodes with the human, one question per dialog with a guess, until nothing is open; when step 0 asked a question it writes the map file that `.pi/docs/impact-map.md` defines and opens it in the review tool with its gate; the Safety rule names the open nodes of a walk ended by enough or a blocker as assumptions. Second half of #165.
- #165 — Clarify step drafts an impact map and walks it with the human. The clarify agent returns a draft map (Why, Who, How, What, Where, each node marked) with one question, the session walks the open nodes with the human, and `.pi/docs/impact-map.md` defines the one map file that opens in the review tool; the create-spec template links that map and its checklist drops the stale archify line; one invariant test file; the two SYSTEM.md lines follow in their own pull request.
- #164 — land_pr names a failed command's error; watch replace hands its slice over. A read-phase command that failed stopped with only the command and its exit code; its stop now carries the command's first stderr line (else stdout), on one line and cut to a fixed length. A watch replaced while its slice was in flight could swallow a token that slice consumed; the replacing watch now settles that slice first, bounded like the wait takeover, and wakes the session once as signalled on a target it names.
- #163 — cmux_orchestrate: a watch verb that wakes the owner session once. One background watch per session for a wait that spans turns: 1-8 owned {surface, token} targets and an optional deadline (default 120 min, max 480); its own loop (15 s slices, a read-only probe once a minute, idle after 3 min) ends on the first event with exactly one wake-up message that carries no screen text. A foreground wait takes an overlapping watch over, close removes its surface, the watch dies with the session, and the boot, send and wait-timeout results carry one reminder line.
- #162 — land_pr: gh repo view takes the repository as an argument. The repository lookup passed -R, a flag gh repo view does not have, so the real gh exited 1 and every landing stopped before the dialog with NEEDS_HUMAN; the repository is now the argument. The fake gh in the tool tests exits 1 on repo view with -R, like the real one, so the suite catches the old call.
- #161 — cross-repo work: worktrees and panes in reachable projects. A project marked "reachable": true in the agent policy file lets a session in another repository add or remove worktrees under its .worktrees/ (git_worktree with repo; one audit line per call in ~/.config/pi/audit/git-worktree.jsonl) and boot a pi pane inside one; unlisted checkouts, subagents and other agent kinds stay refused. Ship the parser on every machine before adding the field.

## 2026-12-18
- #160 — land_pr: one approval lands a pull request. A new tool lands one pull request of the session's own repository after one human dialog: squash merge pinned to the shown head commit, fast-forward of the main checkout, the configured sync and after-commands from the human-owned ~/.config/pi/land-pr.json, and cleanup of the branch and worktree; human sessions only, an agent session is refused. The host-run helpers move to lib/outside-run.ts with a new runArgv (an argument list, no shell), and the sync script gains --json.
- #159 — Push rule: judge the checkout the push runs in. The protected-branch rule reads the branch of the checkout git would push from (-C, --git-dir, GIT_DIR=, an earlier cd) instead of the session folder's, in all three callers; a checkout it cannot resolve is refused
- #158 — Subagent rules: factory driver exception. A factory driver pane may start the factory's SubagentWorkflow for the one run folder its task names; it spawns nothing else.
- #157 — Single switch --no-sandbox, and agent approvals. Danger mode and the mandate mode removed; --no-sandbox counts only in a human session after one startup question; agent-started sessions carry a spawn marker, show no dialogs and cannot press Enter on one; new approve_outside tool for audited single-use approvals; approving option first in dialogs
- #156 — Seed-phrase rule: catch a phrase with sentence punctuation, quotes or list markers. A list marker between list words is skipped, an opening quote starts a fresh run, and sentence punctuation or a closing quote after a word ends the run after it; the character sets are policy data
- #155 — SYSTEM.md: drop the pointer to the removed ocr agent type. The spawn rule no longer names an agent type that was removed with the OCR-on-read change
- #154 — Security guard: block a bare seed phrase in a prompt. Prompts holding 12 BIP39 words in a row are dropped; the commit scan only warns
- #153 — OCR on read: a text-only session gets an image's text automatically. A new extension sends an image a text-only session reads to the ocr role's models and puts the fenced transcription into the read result; the ocr agent type is removed
- #152 — Remove the bash_mutations_disclosed gate check. The end-of-run gate no longer warns about files shell commands changed; the path extractor that fed the check is deleted and the shared bash tokenizer stays

## 2026-12-17
- #151 — Clarify step: workflow step 0 and clarify model role. Adds a read-only clarify agent on its own role prompt that returns one question or a one-line task before research, plus /clarify
- #148 — Pi's bridge runs no Claude Code hooks. A pi-claude-bridge patch sets disableAllHooks on the provider query; the judged-call records and the hook's record lookup are deleted; the Claude hook now guards plain Claude Code sessions only; the spawn guard refuses every spawn that sets isolated
- #149 — Skill audits: a plain-text skill needs one yes, no audit turn. A static check with no model runs before the audit turn of /skill-import and --reaudit; a folder with no finding gets its entry after one human yes on its file list and hash (checkedBy static-check), any finding runs the full audit; --reaudit audits the checkout copy over a stale global mirror; every gate refusal names /skill-import --reaudit <name>
- #150 — Lean Pi step 10: image reading through the ocr role. An ocr agent file makes the type exist: it reads images with the read tool and no other tool, the model-roles guard fills the model from the ocr role, and the delegation policy names the type for images
- #147 — Lean Pi step 5: remove the ORCA leftovers. The session proof no longer reads the retired worker-handle variable (a session is classified the same with or without it), and two folders that no longer exist leave the lead-grant refusal list and the fence and human-render deny list.
- #146 — Packages load once at startup. The project settings track the package list under globalPackages, a key Pi ignores, so each package is imported once from the global install; the sync maps it to the global packages key
- #145 — Lean Pi: cut fixed session context by settings and deletions. The workflow tool's authoring manual moves behind a skill pointer, two unused pi-lens tools switch off, and references to three unused skills go
- #144 — weigh: one command prints the weights of this Pi setup. npm run weigh prints fixed context (registered and sent tools, per group), the settled-startup median over 5 time-limited starts, guard-code lines and test lines; baseline and how to measure in docs/reference/startup-perf.md

## 2026-12-16
- #143 — Human sessions read the home folder and skip agent guards; agent sessions unchanged. The session kind is decided once in lib/session-kind.ts, every guard-core deny carries a kind a human session can skip, and the skill-audit gate stays on in danger mode.

## 2026-12-15
- #142 — ledger: record pi-lens 4.6.2 skill audits (PASS). pi-lens 4.6.1 -> 4.6.2; the four shipped skills are byte-identical to the audited 4.6.1 versions, so PASS entries were recorded for 4.6.2.
- #141 — chore(patches): mark pi-lens declaration-walk-ignore reviewed for 4.6.2. Re-reviewed against pristine 4.6.2: patch still needed and correct, only the Reviewed-Version header moves.
- #140 — Freeze the provider_quota prompt section per session. The quota section is the cached prefix of every request; it was re-rendered from live readings every turn, so each reading change re-billed the whole conversation. Render it once per session at its first successful render and reuse the frozen text.

## 2026-12-14
- #139 — ledger: record one skill audit, sort pi-lens entries. One new PASS entry (risk tier L2) for a skill kept outside this repo; the pi-lens 4.6.1 entries are sorted, their content unchanged.
- #138 — grill modes: delegate or answer, without the wall of text. Step 5 of the coding workflow replaces the grill wall of text: a fresh review worker prepares a dossier, the human picks one of four answering modes (cards, browser, guarded delegation, full delegation), and one sign-off ends the grill and serves as the approval step; the grill-me, create-spec and cmux-orchestration skills, SYSTEM.md, SUBAGENT.md and the plannotator reference carry the new rules, and the three changed skills are re-audited in the branch ledger

## 2026-12-13
- #137 — chore: refresh pi-subagents 0.27.0 patches, surface apply errors, speed up test suite. Regenerated the three @tintinweb/pi-subagents patches for 0.27.0; applyPatch and pi:package-patches now print git apply write failures (with a sandbox hint under SANDBOX_RUNTIME=1) instead of failing silently; subagent patch tests share test/helpers/patched-subagents.ts so they test the worktree's patches without writing to .pi/npm, and workflow-guard-patch drops its hardcoded version pin; plain full npm test skips sandbox-only tests unless PI_TEST_SANDBOX=1 is set and trims redundant test spawns
- #136 — model roles: add a models intelligence reference and re-offer zAI. A top-level models key maps each provider/id to its base model and Artificial Analysis Intelligence Index (peak effort); the fail-closed validator accepts it; the engineering roles re-offer the zAI alternatives #123 removed; ocr stays.

## 2026-12-11
- #135 — danger mode: `--danger` flag and `/danger` command turn off the sandbox and every guard for the top-level session and restrict the tool set to bash + Agent + codemode; subagents stay fully guarded via `shouldStandDown` (`isDangerMode() && !isSubagentContext(ctx)`) because pi-subagents runs children in-process; state is per-process and never persisted, so stop + resume returns to guarded. Seven guards stand down at their blocking hooks; `sandbox-bash` bypasses nono for the top-level session only.
- merge planning skills: `create-plan` merged into `create-spec`. The two skills were ~70% the same. The new skill produces one document type with a human-readable top section (for approval) and an AI-readable bottom section (for implementation). The agent assesses the change size and decides depth. Research is optional for small changes, mandatory for larger ones. No HTML render step.
- #134 — run_outside_sandbox: the mandate line moves into the footer. The pass counter is an extension status (`Mandate · <n> runs · <command>`), shown by pi-zentui in the footer's right zone and truncated there, instead of a widget above the editor
- #133 — config changes never touch tests; two communication rules. `SYSTEM.md` gains the tests-prove-behaviour rule and two Communication rules (top-1% standard; reflect before the next step); `AGENTS.md` 'Docs pinned by tests' becomes 'Drift guards'; wording and version pins in tests relaxed to fixture-derived tokens; `add-coding-standard` names config-coupled tests (ledger re-recorded); the `-o` package patch is reviewed for pi 1.9.1
- #132 — docs sweep and changelog. The 2026-12-08 lines without a number get theirs (#103, #108, #109 by the pull request that added each line; #105 and #107 a line of their own), so changelog:check --since 2026-12-08 exits 0; stale docs fixed: the 90 s sleep limit and the close default in .pi/extensions/AGENTS.md, the same close claim in gates-and-guards.md, the guarded .Config.Entrypoint note in tool-upgrades.md, no zAI alternative for the research role in the machine-config example, and the changelog scripts in Architecture.md
- #126 — docker guard: a guard that explains itself. `guard docker --check -- <argv>` prints the guard's decision (`allowed`, `docker refused: <reason>`, or `undecided without the daemon`) and runs nothing; a compose service's `security_opt` passes only when every entry is exactly `no-new-privileges:true`; `system df` and `system info` pass on the Mac; a path refusal says the guard reads only the project folder and that a `sandbox_grant` does not reach it; a failed compose check prints the tail of the child's stderr.
- #130 — bounded waits: sleep limit 90 s with open workers, stale dialog wording fixed. The sleep limit while worker panes are open rises from 30 to 90 seconds; the two tests that pinned the number 30 read the limit from the module and assert the decision; the stale wording that a worker dialog closes after about 120 s is replaced by the step-2 behaviour (a dialog waits until someone answers it, so a long sleep delays your reaction to it) in the module comment, the [SLEEP] reason and the docs.
- #131 — run_outside_sandbox: the standing grants come first (agent-friction step 14). useMandate leaves the schema; the described skipMandate asks the human and skips the skill route, the mandate and exact commands; after a mandated run whose write the fence denied on its own deny list, the tool offers one dialog for the same command outside the fence (none for a snapshotted script, a pinned merge or an aborted call), audited as a dialog pass with afterFenceDenied
- #129 — approvals that stand. `SYSTEM.md` Safety gains a closed list of standing approvals that replace the approval message only (the change the user's message names; the doc edits a just-stated rule requires for it; memory writes, `personal_remember` keeps its dialog; the changes a human-approved plan, spec or traced brief names; inside a brief, the cleanup after a pull request the session opened merged — its branch when the tip is the merged head, its clean worktree, its `$TMPDIR` files outside `pi-reports`, never `--force` or `rm -rf`), the rule that a blocked step does not end the turn unless an ask, wait or stop rule holds it, and an order of precedence (guards, the human's own chat, `SUBAGENT.md`/`AGENTS.md`/`SYSTEM.md`, profile, skills, memory); the destructive-ops bullet, workflow step 11, the `AGENTS.md` Session end bullet, the brief template and the lead runbook point to the cleanup approval
- #128 — cmux tool keeps the clock. `boot` starts a clock per surface and `send` appends the `[time: …]` tag itself (`budgetSeconds` restarts the clock and sets the budget; a text with a tag, or a surface without a recorded start, is sent unchanged); `close` passes `--force` by default on an owned surface (`force: false` sends none); `read-screen` says when the pane holds fewer lines than asked; `wait` answers carry the worker's `provider/model:level` line; the stale comment that a worker dialog closes after ~120 s is fixed; the `cmux-orchestration` skill says the tool writes the tag, commands belong in the task file, a signalled worker runs until `close`, and a small task runs inline before a pane
- #127 — docs and memory (agent-friction step 11). The provider_quota section carries an hour-precise stamp; hindsight-repo sets HINDSIGHT_PAGE_SEARCH_LIMIT 3 and HINDSIGHT_REFLECT_BUDGET mid when unset; the sandboxed-bash skill gains nine symptom rows; the hindsight-memory skill and reference describe the agent route for server commands; a new .pi/docs/lead-runbook.md, pointed to from SYSTEM.md and the brief template
- #123 — model roles: the engineering roles offer no zAI model. The six zAI alternatives left the lead, review, implementation, research and adversarial roles; implementation keeps its iqRouter/grunt default; the configuration reference's overlay example names iqRouter/grunt; the eight tests that pinned zAI ids of the live file now read the loaded file and assert decisions, never a model id.
- #125 — changelog tool and the commit rule. `npm run changelog:line -- <n> "<title>. <what changed>" [--date YYYY-MM-DD]` adds the line under the merge date (read with `gh pr view` without `--date`), idempotent, creating the date heading in newest-first order; `npm run changelog:check -- --since YYYY-MM-DD` lists merged pull requests without a line (`gh pr list`, or `--input` for tests) and exits 1 naming them, read-only, refusing a `gh` list at its limit; `changelog-line.ts` owns the line format; `AGENTS.md` says never commit on `main` and land through a pull request from a `handsoff/*` worktree, and when to run the two tools (preflight and before a merge, not the gate)
- #124 — test hygiene: the gate passes in a worktree. The write-reach fixtures of `read-boundary-guard.test.ts` move to the temp folder with the temp exemption off, so its two prompt tests pass in a linked worktree; the session-grants, path-normalization and no-answer suites remove their temp folders; `yaml` is declared as a dev dependency at the installed version; the last two real-spawn spots in `mandate` and `visual-diff` get the 60 s budget; `test/AGENTS.md` notes `npm ls` extraneous in a worktree and states the testing rule (tests prove behaviour, not config)
- #122 — /orchestrator: the flag granted in the session. `/orchestrator` (or `on`) grants the running session what `pi -o` grants, after the four checks that need no flag (a human-driven lead session, not a cmux lead, not sandboxed, mandate not paused); `off` revokes; `status` and `/mandate status` print a `flag:` line naming the source; the grant lives in memory and ends with the session
- #121 — run_outside_sandbox dry run. `dryRun: true` reports the route a command would take (`mandate`, `policy-command`, `skill`, `delegation`, `dialog`) and runs nothing: no dialog, no command, no rate pass, no notice, one audit line with phase `dry-run`, a mandate snapshot copy deleted; a refused command fails with its refusal reason (audit `decision: refusal`); the sync dry run prints a notice for an unreadable `~/.claude/CLAUDE.md` and still prints its lists, while a push still fails
- #119 — graphify-first guard: follow `cd`, read `-c` bodies, name unseen input. A literal `cd` in the current shell moves the folder later searches are judged in, and targets and operands resolve through symbolic links, so `cd <other-repo> && grep -rn x docs` and `bash -c 'grep -n x /tmp/f'` pass. The folder becomes unknown (fail closed) after a `cd` with `$`, a backtick or a glob, `cd -`, an unresolvable target, `CDPATH`, `pushd`/`popd`, or a `cd` in a subshell, group, function or control body. A `-c` body is judged like the outer command (first non-option word, depth 3). `git grep` with its own work tree and an operand a same-line `ln`/`cp`/`mv` may create count as inside. A block caused by input the guard cannot see names that input (a variable name or a fixed label). `SYSTEM.md`: a declared skip is a report, not a lift. `gates-and-guards.md` describes the rules and the `&&`/`||` known gap
- #120 — security guard: `docker inspect` judged by field, refusals name the segment. Every `-f`/`--format` value up to `--` is read wherever it stands (also `-sf` clusters), so `docker inspect web --format '{{.Name}}'` and `--type container --format …` pass; a format that names no field (empty, the `json` keyword) is refused. A field path is refused for a segment `env`, `LogConfig`, `LogDriver`, `Log`, `Spec` or `Options`, for `.Config`/`.ContainerConfig` beyond `Image`, `Hostname`, `User`, `WorkingDir`, and for a whole object; `HostConfig.*`, `State.*` and `NetworkSettings.*` fields pass, and the reason names the field. `image`, `volume`, `service`, `config` and `plugin inspect` get the same rules (`docker image inspect redis` passed before). A refused line of several commands names the refused segment (number, count, text cut at 120 characters, hidden when it matches a secret pattern) and says nothing ran; a `cat`/`tee` heredoc that stores `docker inspect` text points at the write tool. `gates-and-guards.md` describes the rules
- #117 — skill-audit gate: printed paths are not reads. The bash token veto skips the words of a command that is one `echo` or `printf` of literal words (no separator, redirect, substitution, `$`, backslash, glob, newline or open quote; the exact first word), so `echo .git/config` passes while `echo "$(cat .git/config)"`, `echo x > .git/config`, a function named `echo`, `command echo` and `ls .git | sort -o.git/config` stay refused; values glued to an option, expanded variables and heredoc bodies are never exempt; `gates-and-guards.md` describes the rule
- #118 — dialogs wait and remind. The seven "allow" dialogs (`run_outside_sandbox`, the protected-config guard, the cmux-escape guard, the two read/write boundary dialogs, skill permissions, the cmux `pane` verb) no longer time out after 120 s; `cmux-status` repeats its desktop notification every 5 minutes while a question waits, at most 12 times, from the session that shows it and never from a worker pane, and stops when the question settles or the session shuts down; the docs lose the 120 s wording
- #116 — docker guard: no volume created by a mount. A named-volume mount on `docker run`/`create` (`-v`/`--volume name:…`, `--mount type=volume,src=name,…`) is refused when the volume does not exist or the volume list cannot be read (fail closed), because mounting a missing named volume would create it; anonymous volumes and compose verbs are not checked.

## 2026-12-10
- #115 — code shape: NASA/JPL "Power of 10" rules adapted to any language. `SYSTEM.md` gains one bounds-and-errors bullet (the rule's only home here); the `review` prompt points at it and treats a violation in a diff as correctness; the `adversarial` prompt and role description add code shape on changed code; `add-coding-standard` gains `references/code-shape.md` (ceilings and rule-to-linter map) and its complexity lines cover code shape (ledger re-recorded); model roles: `implementation` defaults to `iqRouter/grunt` (medium|high), no grunt entry allows `xhigh`, the z.ai alternatives are pinned to `high` (GLM 5.3/5.4 have no `medium`; Pi would round it up), a new `test/model-roles-supported-levels.test.ts` pins every z.ai role level to the pi-ai model data, and the cmux worker roster and its example boot `iqRouter/grunt:medium`; the review role runs Opus at medium only, so its description and agent prompt now point at a high alternative for security boundaries and large diffs; the local-roles and overlay examples list only levels the model offers (the research example moves to Claude Haiku for `medium`)
- #113 — hindsight: keep PostgreSQL starting after an unclean shutdown and warn when memory is down. `hindsight-compose.yml` passes `max_active_replication_origins=0` so startup never reads `pg_logical/replorigin_checkpoint` (the 0-byte file after the 2026-12-10 reboot crash-looped 43 starts; `max_replication_slots=0` does not help, verified on the image's PostgreSQL 18.1); `hindsight-repo.ts` probes `/health` at session start, retries once after 10 s and warns when both fail; `hindsight.md` gains the Troubleshooting entry, the upgrade check and the session-start warning
- #114 — test: explicit 60 s timeouts for the blocks that stall on real git and fs. the blocks in `test/run-outside-sandbox.test.ts`, `test/visual-diff.test.ts` and `test/skill-import.test.ts` that spawn real git and bash children or do synchronous file work carry an explicit 60 s timeout, so a machine stall of a few seconds no longer fails them

## 2026-12-09
- #112 — hindsight-repo: a folder inside no git repository gets its own memory bank when the folder pi starts in holds `piSettings.json` with `useMemory: true`; nothing walks up past a missing `.git`, so a parent's file never opts a folder in
- #111 — hindsight-repo: a linked worktree with no `piSettings.json` of its own falls back to the main checkout's opt-in (its own file, even invalid, always wins, so a worktree can still opt out); a comma is refused in the main checkout path too; the worktree opt-in rules are restated in `hindsight.md`, `configuration.md`, the extensions AGENTS.md, and the `hindsight-memory` skill (ledger re-recorded)
- #110 — coding-workflow: a new Attack step runs the `adversarial` role on every plan or spec before the grill (optional again after implementation); `create-spec` and `create-plan` require a final docs-and-changelog step; each workflow step names its model role. Slash commands: /code and /c open VS Code in the session's current directory; /plan and /p dispatch the agent to open Plannotator on the current code changes or the latest spec/plan

## 2026-12-08
- #109 — provider-quota: the section's printed percentages are floored into 10-point buckets and the suggestion header drops its live number, so a refreshing quota snapshot no longer rewrites the system prompt and re-bills the cached prompt prefix; the dispatch rule and the /quota report keep exact values
- #109 — archify: removed from the skill library. `plan-view` now renders diagrams as diagram-design HTML, so nothing calls the archify binary any more; the historical research and security-review documents that name it stay as records of what was investigated
- #108 — add-coding-standard: the standard it writes now asks for a per-PR changelog entry, an anti-overengineering rule, and a complexity ceiling measured with the linters already in the project
- #108 — create-spec: a spec tells the agent to verify past the human's acceptance criteria — performance, accessibility, coverage, complexity and the regression surface — and points at hill-climb
- #108 — cmux-status: a worker pane a nested agent booted no longer fires a desktop notification; human panes, handsoff leads and orchestrator-role workers still do
- #108 — diagram-design: the skill library gains cathrynlavery/diagram-design (MIT, pinned at 6b8ce86) as the diagram authoring skill, carrying the two validators and the asset templates it needs
- #108 — boundary-guard: the file tools follow the sandbox's write grants — a write entry in `~/.config/nono/pi-local.json` or the profile (`allow`, `write`, `allow_file`, `write_file`) also passes `write` and `edit` with no prompt; a symlink grant root and any path under `~/.config/pi` or `~/.config/nono` never pass
- #107 — docs: CHANGELOG line for #106.
- #106 — cache-warm script: the temp copy of models.json is private, removed on every exit path, and excluded from the sync
- #105 — docs: CHANGELOG line for #104.
- #104 — graphify guard: a repo search that walks back out of `node_modules` stays guarded, and a non-literal operand fails closed
- #103 — z.ai cache: remove the futile zai-warm forcing (z.ai's cache is best-effort with no TTL; warms landed cold)
- #102 — docs: CHANGELOG lines for #96 and #101; commit the Plannotator config follow-up
- #101 — cache warming: `scripts/cache-warm-metadata.sh` sets the promptCache TTL metadata for subscription models, with setup docs (step 6.14) and a removal mode

## 2026-12-07
- #100 — cache warming: force the warmer for big z.ai GLM prompts (zai-warm) and forward the bridge's cache metadata

- the planning skills are split back into `create-plan` and `create-spec`, and `plan` is removed
- #99 — feat: model-field-set script for safe models.json field edits
- #98 — docs: note that a truncated response can select a compaction
- #97 — chore: deny the four unreviewed install scripts
- #96 — test: stop the audit-refusal flake from the random fixture suffix
- #95 — docs: CHANGELOG lines for #78, #93, #94; fix the stale spec-template pointer
- #94 — test: the sandbox denies the cmux socket
- #93 — Wave 2026-12-07: policy file, simplification, security and feature PRs (#79-#92)
- #92 — workflow: guard gate commands, close vm escapes, role models for workflow agents
- #91 — Per-role system prompts for role agents
- #90 — overlay: /overlay command, project-scoped links, overlay-carried roles and settings
- #89 — guards: read a changed skill as data; skip the graph guard outside the repo
- #88 — skill-audit skill: AST06, AST08, AST09, AST10 and a risk tier
- #87 — Show provider quota before long work
- #86 — Telemetry off-switches for the tool stack
- #85 — policy: one human-owned agent-policy.json for mandate, commands and editPaths
- #83 — security: deny git options that make git run a program
- #82 — One planning skill, rules stated once, fewer wording tests, faster tests
- #81 — guards: one launcher and one checker harness for gh, ssh, glab, docker
- #80 — role checks: refuse cmux verbs and git_worktree in in-process subagents
- #79 — boundary-guard: merge write-boundary-guard into read-boundary-guard
- #78 — chore: record skill re-audit approvals of 2026-12-07
- #84 — Mate: footer shows a linked repo with Mate off; Mate companion skills load with a warning
- #77 — mandate: pass any model in a session started with --orchestrator
- #76 — gh-guard: keep isApproveFlag inside security/ so the gh sandbox can load the checker
- #75 — Model roles: allow xhigh for the lead role's iqRouter/grunt alternative

## 2026-12-06

- #74 — cmux follow-ups: wait budgets 10/30/60/90, events-first signaling, dialog and idle detection, loop guard
- #73 — Quick batch: cwd-swap follow-ups, role-agent docs, spec verification, CHANGELOG
- #72 — Orchestrator mandate (Phase 1): version 1 passes only git and gh
- #71 — feat: deny the software-factory owner folder to sandboxed bash and the file tools
- #70 — Model roles: adversarial role, level lists on alternatives, iqRouter options
- #69 — Take a machine-wide lock for full test runs, split slow test files

## 2026-12-05

- #68 — cmux: send-key and close only on booted panes; dialog lists No first
- #67 — sandbox: deny renaming trusted folders (cwd swap, task 347)
- #66 — feat(git-worktree): accept factory/<name> branches
- #65 — chore: record skill re-audit approvals of 2026-12-05
- #64 — cmux: reliable worker panes, multi-target wait, sleep rule, role in tab title
- #63 — feat(agents): model roles as subagent types
- #62 — chore: record skill re-audit approvals of 2026-12-05

## 2026-12-04

- #61 — docs: neutral domain-skill wording in hill-climb, correct README sync rule
- #60 — git_worktree: copy the main checkout's code graph into a new worktree
- #59 — Overlay follow-ups: setup 10.6 gaps, example skill/agent, crashes.json sync keep-rule
- #58 — chore(overlay): remove personal items from the public repo
- #57 — chore(skills): re-audit after PRs #45, #54, #55

## 2026-12-03

- #56 — fix(sync): never delete, overwrite or import pi's self-managed install
- #55 — feat(model-roles): descriptions, thinking level lists and alternatives per role
- #54 — feat: personal overlay support, per-user defaults, model roles as data
- #53 — chore(skills): re-audit the four skills changed in PR #50
- #52 — test(sync): give the dry-run cases a 30 s timeout
- #51 — feat(skills): skill-declared permissions (pi-permissions.json) for run_outside_sandbox
- #50 — feat(cmux): socket boundary — nono denies the cmux socket; cmux_orchestrate tool
- #49 — chore(skills): re-audit the five skills changed in PR #44
- #48 — perf(test): full suite 180 s -> 44 s; test-worker cap 2 -> 8
- #47 — fix(sandbox): turn off the cmux CLI's Sentry reports (privacy)
- #46 — docs: bring docs and examples up to date with PR #44
- #45 — Feat/ssh guard extra hosts
