# Adversarial report — land_pr spec — 2026-12-18

> Verbatim from the adversarial agent (role `adversarial`; the model id is left out). Its own report file was not written; this is its final message.

**VERDICT: FIX FIRST**

The design (one human-only tool, one dialog, fixed steps, rules in code) is sound and the census justifies it. But the spec has five security gaps that let the tool do something the human did not see, and several acceptance criteria are vague or incomplete. All are spec-text fixes, not redesign.

## Findings

### Critical

**C1. The sync step runs repo-controlled code after the yes, and the dialog never shows it.** The configured command `npm run -s pi:sync-global` resolves `pi:sync-global` from the checkout's `package.json` (`package.json:25`) and runs `scripts/sync-pi-config.ts` — both from the checkout. The dry run shown in the dialog is the *pre-merge* version; the real run after fast-forward is the *merged PR's* version. A PR can change the sync script or add a `prepi:sync-global` hook. AC6 (`spec` §3, dialog criteria) lists PR number, title, head commit, repo, steps, sync lists, cleanup items — but **not the PR's changed files**, even though `PrFacts.files` already exists. So the human approves "merge" without seeing that the PR rewrites the script that will then execute on the host. AC13 does not help: it re-runs the dry run with the *same merged script* and compares its own output to itself. This breaks the owner's rule "no script may be approved because it can change between the yes and the run." **Fix:** AC6 must include the PR's changed files, and the tool must flag (or refuse) changes under `scripts/`, `package.json`, `.pi/extensions/`, `.pi/security/`. State in §5 that the sync executes merged repo code and the human's merge approval is what covers it.

### High

**H1. The branch-name regex is weaker than the one it should reuse.** Step 4 guardrail checks the branch against `^[A-Za-z0-9._/-]+$`. That class allows a leading `-` (so `--upload-pack=…` passes) and `..`. `git-worktree.ts:207` (`checkBranch`) explicitly rejects a leading `-`, `..`, and dot-segments. The branch is used as an argument in `git push origin --delete <name>` and `git branch -D <name>`; a leading `-` is parsed as an option. **Fix:** reuse `checkBranch`'s rules (no leading dash, no `..`, no dot-segments) and pass refs as `refs/heads/<name>` or after `--`.

**H2. `cwd`/origin is never checked against the PR's repository.** AC2 only requires `cwd` to be a git checkout under the session folder or `~/Projects`. Nothing ties the checkout's `origin` to the PR's base repo. `git push origin --delete` and the fast-forward would then operate on the wrong repository. The dialog shows "the repository" but the spec never says it is verified. **Fix:** refuse when `origin` does not resolve to the PR's base `owner/repo`; pin the expected repo in the human-owned config (keyed by folder).

**H3. No post-merge verification before fast-forward.** After `gh pr merge --squash`, the tool fetches and `merge --ff-only origin/<default>` (AC11). It never checks that `origin/<default>` advanced by *exactly the one squash commit*. If anyone else pushed to the default branch between merge and fetch, the fast-forward drags that unknown commit into the human's `main`. `--match-head-commit` (AC9) pins the *head*, not the *base tip*. **Fix:** record `origin/<default>` tip `P0` before merge; after fetch require `P0` is an ancestor of the new tip `T` and `git rev-list --count P0..T` is `1`; else stop before ff. Pure, testable.

**H4. `SAFE_GIT_ARGS` does not cover what the spec claims.** `git-worktree.ts:10` is `["-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null"]` — hooks and fsmonitor only. It does **not** neutralize repo-local `alias.*` (aliases override builtins, so `git push` can run an alias), `core.sshCommand`, `credential.helper` (which `gh` over https also triggers), `core.askPass`, `url.*.insteadOf`, `core.gitProxy`, or `filter.*.smudge/clean` (run on checkout during `merge --ff-only`). `GIT_CONFIG_NOSYSTEM=1` (`git-worktree.ts:470`) disables system/global config but **not** repo-local `.git/config`. The spec's "no hooks, no fsmonitor" is accurate but incomplete. **Fix:** add a pure refusal when `git config --local --list` contains any deny-listed key (`alias.`, `core.sshcommand`, `credential.`, `core.askpass`, `url.*.insteadof`, `filter.*`, `core.gitproxy`, `protocol.ext`, `diff.external`, `merge.tool`).

**H5. The argv spawn helper the guardrail promises is in no step.** Step 4 says "every child gets an argument list, not a shell string." The only spawn helper moved is `runOutside` (`run-outside-sandbox.ts:216`), which is `spawn("/bin/bash", ["-c", command], …)` — a shell string. `git_worktree` uses synchronous `spawnSync(realGit, [...SAFE_GIT_ARGS, ...args])` with no process-group kill or output cap. So the tool needs a **new** async argv runner (group kill, caps, timeout) that Step 1 does not produce. Also unspecified: resolving a trusted `git`/`gh` binary outside agent-writable roots, as `sandbox-bash.ts:549-550` does for `git_worktree`. **Fix:** add the argv runner to Step 1's file list and name the binary-trust rule.

### Medium

**M1. PR title can forge dialog lines.** AC6 puts the title in the `ctx.ui.select` message unsanitized; newlines or ANSI escapes spoof steps/options. **Fix:** strip control characters and cap length before showing.

**M2. AC13's "more than the PR's own files" is undefined.** Sync lists are global-agent-relative (`extensions/x.ts`); `PrFacts.files` are repo-relative (`.pi/extensions/x.ts`). No mapping is given, and the post-ff dry run is itself a host command with no audit line. **Fix:** define the path mapping and audit the re-run dry run.

**M3. AC15 "remaining steps" is undefined.** State derivation (PR `MERGED`, main already at `origin/<default>`, branch/worktree already gone) is not specified per step. **Fix:** define each step's done/skip predicate.

**M4. AC5 wording is vague.** "stash-free but conflicting state" does not name the checks. A dirty checkout whose files the ff would overwrite is not clearly covered. **Fix:** name the exact git pre-checks (HEAD on default; HEAD ancestor of `origin/<default>`; no dirty file the ff would overwrite).

**M5. Fork PRs are not handled explicitly.** For a fork, `headRefName` lives in the fork, not `origin`; `git push origin --delete <headRefName>` targets the wrong repo. AC14's tip check catches it by accident, but `PrFacts` has no `headRepository`. **Fix:** add `headRepository`; skip remote delete when it differs from base.

**M6. `docs/Architecture.md` is stale and missing from Modify.** `docs/Architecture.md:28` says "37 extension files"; `land-pr.ts` makes 38. The AGENTS.md rule "Docs and examples move with the code" binds it. **Fix:** add `docs/Architecture.md` to Modify.

### Low

**L1.** `PrFacts` lacks `statusCheckRollup`; a PR with failing required checks passes `mergeable: MERGEABLE` (AC3) but `gh pr merge` fails at the merge step. Show it or refuse.
**L2.** Auto-delete-branch repos delete the remote branch at merge; AC14 should treat "remote branch already gone" as done, not failed.
**L3.** The `after` command `pi:package-patches -- check` can report `needed`; the spec never says what happens. State: report, leave `apply` to the human.
**L4.** AC20's "byte-identical" text-output test pins wording, against "tests prove behaviour, never wording." Accept as a CLI-contract exception or test structure.
**L5.** Realpath the worktree path before the `git status --porcelain` clean check (a symlinked path is followed by git).
**L6.** AC17 says "before the first mutating command" but never defines which read-phase commands (`git fetch` writes refs) count as mutating.

## Q1–Q7

**Q1 (config location):** Human-owned `~/.config/pi/land-pr.json` is right. *Against:* it could be a key in the existing `agent-policy.json`, one fewer file — but that file is a grant store, not structured per-repo config, and `piSettings.json` is clone-controlled (`docs/reference/configuration.md:239`). Keep the new file.

**Q2 (uncommitted files):** List separately, do not stop. *Against:* another session's half-done work goes live. But the owner's checkout almost always holds such files, so a stop makes the tool unusable. Keep, but the dialog must lead with the foreign list (the spec's own risk row says so).

**Q3 (draft PR):** Mark ready under the same yes. *Against:* ready triggers CI the human may want to wait for. But AC3 requires `MERGEABLE` and branch protection gates checks. Keep.

**Q4 (missing changelog):** Stop before the dialog. *Against:* the tool could add the line post-merge. That changes the head or adds a second commit on `main`, against the one-commit rule. Keep the stop.

**Q5 (cleanup in same yes):** Yes, under AC14's three conditions. *Against:* cleanup is destructive; some prefer a separate question. The owner chose one dialog and AC14 is fail-closed. Keep.

**Q6 (other repos):** Yes, for `~/Projects` checkouts named by `cwd`. *Against:* widens the surface; a cloned repo's `origin` could be attacker-controlled. Mitigate with H2's origin check. Keep, conditional on H2.

**Q7 (replace the merge card):** Yes. *Against:* the card carried the gate/review evidence; the tool's dialog shows only `PrFacts`, so the human can approve without seeing evidence. The agent must post evidence in chat *before* the call, and the spec should require it. Keep, with that requirement added.

## Could not verify

- Whether the sandbox denies writes to the checkout's git config file — my `grep` for it was refused by the skill-audit-gate content guard (false positive, as the census notes); I did not work around it. I took the task's threat-model premise (agent controls git config/hooks) as given.
- Contents of `scripts/AGENTS.md`, `test/AGENTS.md`, `.pi/AGENTS.md` (same guard refusal) — so I cannot confirm whether they enumerate sync flags or test files and would go stale.
- Whether `gh` authenticates after `scrubEnv` strips `*TOKEN*`/`*AUTH*` (`run-outside-sandbox.ts:168-180`) — `gh` likely uses its keyring/`hosts.yml`, but I did not confirm.
- The exact `gh pr merge` flag table (`gh-policy.ts:70`) — I saw the merge refusal (`gh-policy.ts:264-266`) but not the flag spec.
- New-line count is an estimate (~1,300–1,700 including tests), not a measured figure.

Report path: `$TMPDIR/pi-reports/land-pr-adversarial.md`