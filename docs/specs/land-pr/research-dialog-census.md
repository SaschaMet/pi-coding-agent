# Dialog census — 2026-12-17 / 2026-12-18, repos P (pi-coding-agent) and F (software-factory)

Research only. Nothing edited. Data source: session logs under `~/.pi/agent/sessions/` (readable), because the audit log itself is blocked (see §6). Every `run_outside_sandbox` decision appends a session entry (`customType: "run-outside-sandbox"` with `decision`, `command`, `cwd`, `reason`, `exitCode`) — `.pi/extensions/run-outside-sandbox.ts:710-717` — so the session logs mirror the audit decisions.

## 1) Numbers

**Headline: 67 outside-sandbox dialogs (all approved) + 61 question cards = 128 human approvals in two days. Zero came from a delegation, skill grant or agent approval.**

### run_outside_sandbox (ros) calls, by decision/route

| Date | Repo | dialog approved | dialog refused | skill | delegation | agent-approval | refusal | dry-run | gate refusal |
|---|---|---|---|---|---|---|---|---|---|
| 2026-12-17 | P | 44 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| 2026-12-18 | P | 21 | 0 | 0 | 0 | 0 | 0 | 2 | 1 |
| 2026-12-18 | F | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **Total** | | **67** | **0** | **0** | **0** | **0** | **0** | **2** | **1** |

- 69 ros tool calls total; 67 produced a session entry, every one `decision: "dialog"` with an exit code (all ran). No refusal entry exists on either day (`refuse()` would have written one, `run-outside-sandbox.ts:384-405`).
- The 2 dry runs (Dec 18 08:48:56 `npm run pi:sync-global` dryRun; 15:51:35 a `cp` command) leave no session entry; the second was refused by the skill-audit gate before execution (error result 15:51:36) — a guard block, not a dialog.
- `approve_outside`: 1 grant issued (Dec 18 17:21:34, command `git --version`, a test), 0 consumed in any scanned session. `sandbox_grant`: 0 calls. `skill-import`: 0 activity.
- Sessions: Dec 17 P dialogs came from session `01a27ec2` (started Dec 16, 43 dialogs) + `01a28576` (1). Dec 18 P from `01a2883c` (21). F from `01a28a59` (2). F has exactly one session on these days (Dec 18 18:10 UTC); no F session exists on Dec 17.
- Worker sessions (`.worktrees-*` folders of both repos): 0 ros entries on these days. Workers never went outside the sandbox; every outside command was run by the orchestrator session itself.

### Command families (67 dialogs; script-bundled commands classified by top-level command)

| Family | Dec 17 P | Dec 18 P | Dec 18 F | Total | Needed a dialog | Typical example |
|---|---|---|---|---|---|---|
| Merge bundle script (`lean-merge*.sh`: rebase+gate+merge+ff) | 5 | 0 | 0 | 5 | 5 | `bash $R/lean-merge1.sh seed-phrase-rule 154 full` |
| Verify/cleanup script ($TMPDIR) | 20 | 1 | 0 | 21 | 21 | `bash $R/lean-cleanup-3.sh gate-bash-warning:152 ocr-on-read:153 seed-phrase-rule:154` |
| OCR debug script | 7 | 0 | 0 | 7 | 7 | `bash $R/ocr-prompt-check.sh <worktree>` |
| Weigh run/debug | 5 | 0 | 0 | 5 | 5 | `cd .worktrees/lean-pi-weigh && npm run weigh` |
| `npm run pi:sync-global` (incl. 2 dry-runs bundled in scripts) | 4 | 3 | 0 | 7 | 7 | `npm run pi:sync-global -- --allow-delete` |
| `gh pr merge` (raw) | 1 | 5 | 0 | 6 | 6 | `gh pr merge 157 -R SaschaMet/pi-coding-agent --squash --match-head-commit <sha>` |
| `gh` other (ready/view/api) | 1 | 2 | 2 | 5 | 5 | `gh pr ready 8 -R <F> && gh pr merge 8 ... --squash` |
| git fast-forward | 0 | 3 | 0 | 3 | 3 | `git merge --ff-only origin/main` |
| git worktree | 0 | 2 | 0 | 2 | 2 | `git worktree add -b handsoff/visible-run .worktrees/visible-run main` (cwd = F) |
| git stash | 0 | 1 | 0 | 1 | 1 | `git stash pop stash@{0}` |
| git reset | 0 | 1 | 0 | 1 | 1 | `git reset --hard HEAD` |
| test/gate runs | 0 | 2 | 0 | 2 | 2 | `env -u CMUX_PI_HOOKS_DISABLED ... npm run gate -- --expect-drift` |
| rm of global config files | 0 | 1 | 0 | 1 | 1 | `rm ~/.pi/agent/extensions/lib/danger.ts ...` |
| worktree link setup | 0 | 1 | 0 | 1 | 1 | `cp -R docs/specs/general-factory .worktrees/... && ln -s .../node_modules ...` |
| rm worktree links | 0 | 1 | 0 | 1 | 1 | `rm node_modules .pi/npm` |
| pty/tty probe | 1 | 0 | 0 | 1 | 1 | `/usr/bin/script -q /dev/null /bin/sh -c 'echo inner-ok; test -t 1 ...'` |

No docker commands on these days. No secrets or tokens appeared in any command line scanned.

### Question cards (`ask_user_question`)

| Date | Repo | Cards |
|---|---|---|
| 2026-12-17 | P | 12 |
| 2026-12-18 | P | 46 |
| 2026-12-18 | F | 3 |
| **Total** | | **61** |

Mix: spec approvals/sign-offs and grill-mode choices (the bulk of Dec 18), plus merge approvals (#144, #157, #158, #159, F#8), sync approvals (Dec 17 13:34, Dec 18 17:12, 20:11), cleanup approvals (Dec 18 17:47, 20:12), and one F card asking whether the cleanup approval "become the rule for all of them" (19:21).

## 2) Per-pull-request dialog sequences (in order, UTC)

**Dec 17** (P, session 01a27ec2 unless noted). The owner bundled steps into scripts: about 1 dialog per PR.

- **PR 144**: card 12:23 "PR #144 verified... How..." then ros 12:24:10 `lean-merge.sh 144` (bundle: rebase+gate+merge+ff). = 1 card + 1 dialog.
- **PR 145**: ros 12:43:40 `lean-merge.sh 145`. = 1 dialog.
- **PR 146**: ros 13:24:08 `lean-step4-verify.sh`, then 13:25:00 `git diff --stat` (read-only, avoidable), then 13:26:12 `lean-merge.sh 146`. = 3 dialogs.
- **PR 147**: ros 13:27:15 + 13:31:32 `lean-step5-verify.sh` (retry), then 13:31:52 `lean-merge.sh 147`. = 3 dialogs.
- **Post-147 batch**: 13:32:45 `lean-step7-facts.py`, then 13:33:33 sync `--dry-run`, then card 13:34 "Run the sync to ~/.pi/agent now?", then 13:34:41 `lean-cleanup-nested.sh`. = 3 dialogs + 1 card.
- **PR 148**: 16:05:45 `lean-verify.sh lean-pi-hooks 148 full`. = 1 dialog.
- **PR 150**: 16:22:57 `step10-finish.sh` + `lean-verify.sh lean-pi-ocr 150`. = 1 dialog.
- **PR 151**: 20:07:33 `gh pr merge 151 ... --squash` (raw; session 01a28576). = 1 dialog.
- **PR 152**: 20:25:57 `gate-bash-warning-publish.sh`, then 21:14:05 `lean-cleanup-3.sh` (shared with 153, 154). = 2 dialogs.
- **PR 153**: 20:56:28 `ocr-on-read-finish.sh`, then cleanup inside 21:14:05 `lean-cleanup-3.sh`. = 1 dialog (+ shared cleanup).
- **PR 154**: 21:06:30 `lean-merge1.sh seed-phrase-rule 154 full`, then 21:14:05 `lean-cleanup-3.sh` (shared). = 1 dialog (+ shared cleanup).
- **PR 155**: 21:16:41 `system-md-finish.sh`, then 21:56:47 `lean-cleanup-3.sh` (shared with 156). = 1 dialog (+ shared cleanup).
- **PR 156**: 21:55:57 `lean-merge1.sh seed-phrase-punctuation 156 full`, then 21:56:47 `lean-cleanup-3.sh` (shared). = 1 dialog (+ shared cleanup).
- **Non-PR traffic**: weigh debugging 12:10-12:21 (5 dialogs), step2 scripts x3, OCR debugging 20:15-20:21 (7 dialogs), `lean-hooks-proof.sh` x2 (14:56, 14:57), `lean-step9-measure.py`, `lean-isolated-count.py`, `step9-clean-scan` ts then mts (16:19, 16:20), sync dry-run + package-patches check (16:32).

**Dec 18** (P, session 01a2883c). Per-command dialogs returned; each merge cost 3-8 dialogs.

- **PR 157**: cards 17:09 "Merge #157 now?", 17:10 "How should your uncommitted audit-ledger change be handled", 17:12 "Run the sync push... delete the 4 orphaned lib files?" then ros 17:10:10 `gh pr merge 157`, 17:11:14 `git reset --hard HEAD`, 17:11:22 `git merge --ff-only origin/main`, 17:11:30 `git stash pop stash@{0}`, 17:12:39 `npm run pi:sync-global --allow-delete`, 17:12:51 `rm ~/.pi/agent/extensions/lib/danger.ts ...`. Plus 2 gate dialogs before (15:56:13, 17:09:26) and `nss-outside-checks.sh` (15:54:47). = 3 cards + 8 dialogs.
- **PR 158**: card 17:47 "Remove the Task 1 leftovers..." then ros 17:48:05 `rm node_modules .pi/npm`, 17:48:11 `git worktree remove --force`; card 17:50 "Merge #158, sync it, and dispatch spec 2A?" then ros 17:50:45 `gh pr merge 158` (exit 1, failed), 17:51:07 same merge retried (exit 0), 17:51:16 `git merge --ff-only`, 17:51:31 `npm run pi:sync-global`, 17:51:52 `git worktree add` (F repo), 17:52:00 `cp -R ... && ln -s ...`. = 2 cards + 8 dialogs.
- **PR 159**: card 20:07 "Merge #159?" then ros 20:08:22 `gh pr merge 159`, 20:11:03 `git pull --ff-only origin main`; card 20:11 "Sync now?" then ros 20:12:06 `npm run pi:sync-global`; card 20:12 "Remove the push-checkout worktree...?" (cleanup ros after this card not found in the log — unverified). Also 19:18:46 `gh api -X PUT` branch protection (1 dialog). = 3 cards + 4 dialogs.
- **F repo from the P session**: 17:51:52 `git worktree add` for F + 17:52:00 link setup (2 dialogs, counted under 158 above).

**Dec 18** (F, session 01a28a59).

- **F PR 8**: card 18:43 "Manual Verification 4 stopped Step 5..." then card 18:56 "Pull request #8 is verified..." then ros 19:16:10 `gh pr ready 8 && gh pr merge 8 --squash`, ros 19:20:02 `gh api -X DELETE .../git/refs/heads/handsoff/visible-run`, then card 19:21 "Seven more pull requests follow this one. May the cleanup you approved today become the rule for all of them?". = 3 cards + 2 dialogs.

**Repeats of substance already approved.** The merge card approves "merge and sync"; the follow-up `gh pr merge`, `--ff-only` and sync dialogs ask the same thing again (157: card 17:09 then 6 step dialogs; 158: card 17:50 then 6 step dialogs; 159: card 20:07 then merge+ff, card 20:11 then sync dialog; F#8: card 18:56 then merge+delete dialogs). The cleanup cards (17:47, 20:12) precede worktree-removal dialogs. Retries add dialogs for one intent: merge 158 failed once (exit 1) = 2 dialogs; Dec 17 verify/hooks/OCR/clean-scan retries about 5 more.

## 3) Existing routes and why they did not apply

Route order in a human session: outright refusals, then skill route, then dialog (`docs/reference/gates-and-guards.md:420`). "The delegation file is never consulted when a human is present — the dialog runs unless a loaded skill [covers it]" (`gates-and-guards.md:423`). Agent approvals "never apply in a session that can show a dialog" (`gates-and-guards.md:500`).

- **Dialog route** — fired 67/67 times. The orchestrator sessions are interactive (human present), so every outside command took this route.
- **Skill route** (`gates-and-guards.md:545,573`): a loaded skill's `pi-permissions.json` lists commands that run with no dialog; audit carries `decision:"skill"`. Applied 0 times — no loaded skill covered any merge/sync/worktree/gate command on these days.
- **Delegation route** (`gates-and-guards.md:425,431-449`): `~/.config/pi/delegations/*.json`, human-owned, expiring. An entry must contain `id` and `expires` (ISO-8601) plus at least one of `exactCommands` (full-string equality), `commandPrefixes` (token-boundary, never with shell control syntax), `cwdRoots` (containment), `editPaths` (pre-approve config-write-guard hits); `subagents: true` is required before a subagent session may use it. Unknown top-level keys invalidate the file. Never consulted in an interactive session — this is why the orchestrator's 67 commands all got dialogs. Used 0 times on these days (workers made no ros calls at all).
- **Agent-approval route** (`gates-and-guards.md:492-501`): `approve_outside` grants one run of one exact command, one folder, one worker, before an expiry; human sessions only; the worker retries. 1 test grant (`git --version`), 0 consumed. A session that can show a dialog cannot use one itself (`gates-and-guards.md:500`), so the orchestrator could not pre-approve its own merges.
- **Workflow-gates delegation** (`gates-and-guards.md:524-535`): `~/.config/pi/delegations/workflow-gates/*.json` lets a gate run on the host with secret env removed; "Undelegated gates are refused" (`:525`). The Dec 18 P gate runs went through the dialog route (2 dialogs) instead of this route.
- **config-write-guard session allow** (`.pi/extensions/config-write-guard.ts:216-247`): the dialog offers "Allow config edits for this session", arming later calls — an existing dialog-reducer, but per session and unlogged. Delegation/policy `editPaths` pre-approve exact hits with no dialog (`gates-and-guards.md:165,513`); coverage unknown (stores unreadable).
- **sandbox_grant** (`.pi/extensions/sandbox-bash.ts:1009-1013`): a lead widens its own read reach for a path it just hit `Operation not permitted` on. 0 calls on these days.

**Delegation files present**: could not list — `~/.config/pi/delegations/` is `path_not_granted` for this sandbox (§6). Repo examples instead: `examples/machine-config/pi-delegations/example.json` (top-level keys: `cwdRoots, exactCommands, expires, id, note, subagents`) and `examples/machine-config/pi-delegations/workflow-gates/factory.json` (keys: `commandPrefixes, cwdRoots, expires, id, note, subagents`).

## 4) Other dialog sources (not in the ros audit log)

| Source | Where logged | Dec 17/18 occurrences |
|---|---|---|
| Question cards (`ask_user_question`) | Session log as tool call + result ("User has answered your questions: ...") | 61 (P 12 + 46, F 3) |
| config-write-guard protected-config dialog (`ctx.ui.select`, Allow once / Allow for session / No — `config-write-guard.ts:222-226`) | Nowhere — no `appendEntry`, no audit line; only inferable from write/edit calls to protected paths | 18 candidate write/edit calls to protected paths (Dec 17: 8, Dec 18: 10, all in `.worktrees/*/.pi/...` from the main session); whether each dialog fired is unverified |
| skill-import audit dialog (`ctx.ui.select`/`ctx.ui.confirm` — `skill-import.ts:275,323,569`) | Ledger records verdicts; the permission dialog itself is not logged | 0 — no skill-import activity on these days |
| `sandbox_grant` | Not a dialog (grant tool); no log found | 0 calls |
| skill-audit gate refusal (guard block, not a dialog) | Tool error result | 1 (Dec 18 15:51:36, a `cp` command refused before a ros dry run) |

## 5) Root causes, ranked by dialogs caused

1. **Interactive route with no standing coverage — 67 dialogs.** In a human session the only no-dialog route is a loaded skill's permissions; delegation files are never consulted (`gates-and-guards.md:423`) and agent approvals never apply to a session that can show a dialog (`:500`). No skill covered any of the 67 commands. This is the umbrella cause; everything below is why each command needed to go outside at all.
2. **Multi-step landing workflow, one dialog per step — about 19 dialogs on Dec 18 alone** (PR 157: 8, PR 158: 8, PR 159: 4). Dec 17's bundle scripts (`lean-merge*.sh` = rebase+gate+merge+ff in one dialog; `lean-cleanup-3.sh` = worktree+branch+remote cleanup for up to 3 PRs in one dialog) show 1 dialog per PR is achievable; Dec 18 regressed to per-command. The merge/sync/cleanup question cards then re-ask, in card form, what the following dialogs ask again — the "repeat in substance" pattern.
3. **Sandboxed git cannot write `.pi/<protected entry>` in the main checkout — every fast-forward/sync touching `.pi/` goes outside.** Seatbelt deny rules for all `PROTECTED_CONFIG_ENTRIES` (`lib/sandbox-bash.ts:649`, list at `lib/protected-config.ts:5-22`) deny `file-write*` under any `.pi` entry at any depth. Evidence: 3 ff dialogs + 3 sync dialogs + 1 `rm` of global config files on Dec 18, plus ff inside the Dec 17 merge bundles.
4. **Git pointer writes are denied in the sandbox, and `git_worktree` refuses a second repo — worktree ops go outside.** The `git_worktree` tool exists because "bash cannot write git pointer files in the sandbox" (`sandbox-bash.ts:529-533`), but it derives the main checkout from the session cwd (`lib/git-worktree.ts:478-490`) and requires the target inside the `.worktrees` folder of that repo (`:557-558`). The F-repo worktree therefore ran as raw `git worktree add` through ros (Dec 18 17:51:52, 1 dialog); P worktree removals also went through ros (2 dialogs).
5. **Retries — about 6 dialogs.** Merge 158 failed once (exit 1, `--match-head-commit` mismatch) = 2 dialogs for one merge; Dec 17: `lean-step5-verify.sh` x2, `lean-hooks-proof.sh` x2, `ocr-direct.sh` x2, `step9-clean-scan` ts then mts.
6. **Unnecessary routing — about 3 dialogs.** Read-only `git diff --stat` via ros (Dec 17 13:25:00); sync `--dry-run` via ros x2 on Dec 17 although the docs say the dry run works in sandboxed bash in a human session (`gates-and-guards.md:263,386`). (Dec 18 08:48:56 used a proper `dryRun: true` — no dialog, the right pattern.)
7. **Question cards as a separate flood — 61.** Mostly spec/decision traffic (grill modes, spec sign-offs), but about 10 are merge/sync/cleanup approvals whose substance the follow-up ros dialogs repeat. The F session card of 19:21 asks whether the cleanup approval should "become the rule for all of them" — the owner already felt this.

## 6) Could not read / not verified

- `~/.config/pi/audit/` (incl. `run-outside-sandbox.jsonl` and siblings): `path_not_granted` for this sandbox (`nono why --self --path ~/.config/pi/audit --op read` returned `path_not_granted`); the `read` tool approval dialog timed out (no human in a worker session). All numbers above are reconstructed from session logs, which mirror the audit decisions via the same extension `pi.appendEntry`.
- `~/.config/pi/delegations/`: `path_not_granted` — file names and keys unknown; repo examples used instead (§3).
- `~/.config/pi/agent-policy.json`: same store, unreadable — policy `commands`/`editPaths` coverage unknown.
- `~/.pi/agent/outside-approvals/`: directory does not exist at scan time; the one Dec 18 grant was a test (`git --version`). Where it was stored: unverified.
- `~/.pi/` top level: `Operation not permitted` (but `~/.pi/agent/` is readable and was used).
- The skill-audit ledger: not read (task rule; also not needed — 0 skill-import activity).
- Whether the config-write-guard dialog actually fired on the 18 protected writes: the guard writes no log, and delegation/policy `editPaths` coverage is unknown.
- Cleanup ros call after the Dec 18 20:12 "Remove the push-checkout worktree" card: not found in the scanned logs.
- Timezone: all timestamps are UTC (session entries); the local offset of the machine was not established.
- Tooling note: the bash content guard refused heredoc segments containing a close-paren, period and bold-close marker in a row, and refused an unclosed apostrophe followed by the word git; both refusals carried a misleading message about a blocked configuration file type. This report keeps parentheses outside bold markers and avoids apostrophes to stay writable. Both are false positives, not security controls.
