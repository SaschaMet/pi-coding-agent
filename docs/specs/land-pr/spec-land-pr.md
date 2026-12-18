# Spec: land_pr — one approval lands a pull request

> Generated on 2026-12-18
> Status: Approved
> Size: Medium

> **Gate:** Implementation is blocked while `Open Questions / Deferred Decisions` has an unanswered item, or while the latest Grill Status row is not `done <date>` or `overridden <date>: <reason>`. Any AI coding agent must stop, ask the user, and wait before changing code, config, migrations, tests, or docs.

## Metadata

- Created: 2026-12-18 · orchestrator session
- Commits: one commit on `handsoff/land-pr`, squash-landed as one pull request (the number is in the final report)
- Back refs: `docs/specs/land-pr/research-dialog-census.md`, `docs/specs/land-pr/research-land-tool.md`, `docs/specs/land-pr/adversarial-2026-12-18.md`, `docs/specs/land-pr/grill-summary-1.md`, `docs/specs/no-sandbox-single-switch/spec-no-sandbox-single-switch.md`

> Append-only lists. Refs are one-way: list what this document builds on; `grep` over `docs/` finds what links here. No secrets.

## Grill Status

> Written only after the sign-off: `done <date>` when the human answered (cards or browser) or no decision was open; `overridden <date>: answers delegated to agent` when a `review` worker answered (a guarded row adds `(guarded; escalated Q<n>, …)`); any other grill-step override as `overridden <date>: <reason>`; a file-skip override (no document exists) in the session summary. The mode and every decision are recorded in the grill summary.

| # | Status |
|---|--------|
| 1 | done 2026-12-18 |

## TLDR

**What and why:** Landing a pull request (PR) means: merge it, move the local `main` forward, copy the new config to `~/.pi/agent` (the "sync"), and remove the branch and its worktree (a second working folder of the same repository). Today each of these is its own command outside the sandbox, and each asks you again. On 2026-12-17 and 18 you answered 67 such dialogs and approved all of them; PRs #157 and #158 cost 8 dialogs each. This spec adds one tool, `land_pr`, that asks once per PR and then does every step.

**How it works:**

- The tool first only reads. It collects the facts: PR number, title, head commit (the exact commit that would merge), whether the PR can merge, which files the sync would update or delete, and what the cleanup would remove.
- It shows all of that in **one dialog**. "Land it" is the first option.
- After yes it runs the steps in a fixed order. Before each step it checks that the facts still match what you saw. If anything differs, it stops and reports which steps are done.
- The rules live in the tool's code, because the usual guards do not see what a tool starts by itself: squash merge only, pinned to the head commit you saw, base must be the default branch, never force, never the admin override.
- Only a human-driven session can use it, for the repository it runs in. An agent session is refused.
- If the PR changes code that would then run on your machine (the sync script, `package.json`, extensions, guards), the tool does not run the sync. It merges, moves `main` and cleans up, and tells you the sync command to run yourself.
- Commands that are special to one repository (here: the sync and the package-patch check) come from a file only you can write, `~/.config/pi/land-pr.json`. A repository cannot give itself extra commands.

**Steps:**

1. Move the "run a command on the host" helpers into a shared module — the new tool needs the same process handling and audit lines — `test/run-outside-sandbox.test.ts` passes unchanged.
2. Give the sync script a `--json` report — the tool must compare the shown lists with the real run exactly, not by reading prose — sync tests.
3. Build the pure planning and checking logic (`lib/land-pr.ts`) — every refuse/stop decision is testable without `gh` or the network — unit tests with fixtures.
4. Build the tool (`land-pr.ts`): read phase, one dialog, run phase, report, audit — this is the user-facing change — tool tests with a fake `gh` and a real scratch git repository.
5. Docs, example config, changelog — agents and you act on these texts — drift tests and the gate.

**What could break:** a step fails after the merge (the PR is merged, the rest is not). The tool reports the completed steps and can be called again: it sees the PR is merged and continues with the remaining steps. Undo of the whole feature: revert the one PR; landing by single commands still works as today.

**How we will know it worked:** the next three PRs in this repository each land with exactly one dialog and no question card, and the audit log shows one `land` line per step.

**Decisions for you:** None open. Decided 2026-12-18, see section 10 and `grill-summary-1.md`.

## Changes at a Glance

No diagram: one linear flow changes; the Changed Flows table in 6.1 shows it.

Step 1 — `.pi/extensions/run-outside-sandbox.ts` — helpers move out, behaviour unchanged

```diff
@@ .pi/extensions/run-outside-sandbox.ts
-function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv { ... }
-function appendAudit(line: AuditLine): void { ... }
-async function runOutside(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> { ... }
+import { appendAudit, runOutside, scrubEnv, type AuditLine, type RunResult } from "./lib/outside-run.ts";
```

Step 2 — `scripts/sync-pi-config.ts` — machine-readable report

```diff
@@ scripts/sync-pi-config.ts
+	// One JSON object on stdout instead of the text report, so a caller can compare runs exactly.
+	if (options.json) {
+		console.log(JSON.stringify({ mode, dryRun, updated, deleted, directoriesRemoved, protectedChanges }));
+		return;
+	}
```

Step 3 — `.pi/extensions/lib/land-pr.ts` — new, pure (sketch of the contract)

```diff
@@ .pi/extensions/lib/land-pr.ts
+export interface PrFacts { number: number; title: string; url: string; state: string; isDraft: boolean; mergeable: string; checks: "pass" | "fail" | "pending" | "none"; headRefOid: string; headRefName: string; headRepository: string; baseRepository: string; baseRefName: string; defaultBranch: string; files: string[] }
+export interface LandPlan { pr: PrFacts; steps: LandStep[]; sync?: SyncLists; cleanup: CleanupItem[]; notes: string[] }
+/** Why this pull request must not be landed, or undefined. */
+export function refusal(pr: PrFacts, checkout: CheckoutFacts): string | undefined
+/** The plan the dialog shows; the same object is checked again before every step. */
+export function buildPlan(pr: PrFacts, checkout: CheckoutFacts, config: LandConfig | undefined, sync: SyncLists | undefined): LandPlan
+/** What changed between the shown plan and now; empty when nothing did. */
+export function drift(shown: LandPlan, now: LandPlan): string[]
+export function mergeArgs(pr: PrFacts, repo: string): string[] // always --squash --match-head-commit <shown sha>
```

Step 4 — `.pi/extensions/land-pr.ts` — new tool; no preview: the file is new and its contract is the acceptance criteria.

Step 5 — `examples/machine-config/land-pr.json` — new example

```diff
@@ examples/machine-config/land-pr.json
+{
+  "repos": {
+    "~/Projects/Private/pi-coding-agent": {
+      "sync": { "dryRun": "npm run -s pi:sync-global -- --dry-run --json", "run": "npm run -s pi:sync-global -- --json", "runWithDeletes": "npm run -s pi:sync-global -- --allow-delete --json", "watch": ".pi" },
+      "after": ["npm run -s pi:package-patches -- check"]
+    }
+  }
+}
```

## 1. Intent

One human approval per pull request should carry the whole landing. The census of 2026-12-17/18 shows 67 outside-sandbox dialogs, all approved, none through a standing route, because in a human session only a loaded skill's permission file avoids a dialog and no skill covers landing. A script would bundle the steps but can change between the yes and the run. A tool in code with a closed input, fixed steps and its own checks removes the repeats without widening what an agent can do unseen.

## 2. Scope

**Modify:**
- `.pi/extensions/land-pr.ts`
- `.pi/extensions/lib/land-pr.ts`
- `.pi/extensions/lib/outside-run.ts`
- `.pi/extensions/run-outside-sandbox.ts`
- `scripts/sync-pi-config.ts`
- `test/land-pr.test.ts`
- `test/land-pr-tool.test.ts`
- `test/sync-pi-config.test.ts`
- `.pi/extensions/AGENTS.md`
- `.pi/docs/lead-runbook.md`
- `docs/reference/commands.md`
- `docs/reference/gates-and-guards.md`
- `docs/reference/configuration.md`
- `docs/Architecture.md`
- `examples/machine-config/land-pr.json`
- `AGENTS.md`
- `README.md`
- `CHANGELOG.md`

**Call:**
- `gh` (`pr view`, `pr ready`, `pr merge`, `repo view`) on the host
- `git` on the host (`fetch`, `merge --ff-only`, `status`, `rev-parse`, `branch -D`, `push origin --delete`)
- `runGitWorktree` from `.pi/extensions/lib/git-worktree.ts` (worktree removal)
- `isHumanSession`, `sessionFacts` from `.pi/extensions/lib/session-kind.ts`

**Forbid:**
- `.pi/security/guard-core.ts`
- `.pi/security/gh-policy.ts`
- `.pi/extensions/lib/delegations.ts`
- `.pi/extensions/lib/git-worktree.ts`
- `test/run-outside-sandbox.test.ts`
- `.pi/SYSTEM.md`

**Out of Scope:**
- A standing approval for a list of PRs (the owner chose one dialog per PR).
- Landing a PR of another repository from this session (decided 2026-12-18; a session in that repository lands it).
- Any route for agent sessions (no `approve_outside` form of landing).
- Question cards in general (61 in the census); only the merge, sync and cleanup cards disappear, because the dialog replaces them.
- Worktrees in other repositories and cross-repository session boot (Task 5).
- Making sandboxed git able to write under `.pi/` (the tool runs git on the host instead).
- The sync script's gap that never deletes files inside `extensions/<dir>/` (own small PR).
- GitLab, Bitbucket, merge queues, merge or rebase merges.

## 3. Acceptance Criteria

Fixtures: tests use a fake `gh` executable on a test `PATH` that answers from a JSON fixture and records its arguments, a real scratch git repository with a bare "origin", and `PI_LAND_PR_CONFIG` / `PI_RUN_OUTSIDE_AUDIT` pointing into the scratch folder. No test reaches the network.

Session and input:

- [x] AC1: Given a session that is not human (`isHumanSession` false: subagent, agent-started, no UI), When `land_pr` is called, Then nothing runs, no dialog is asked, and the result ends with `NEEDS_HUMAN`. Verified: `npm test -- test/land-pr-tool.test.ts`.
- [x] AC2: Given input with an unknown field or a non-integer `pr`, When called, Then it is refused before any process starts. The tool has no folder input: the repository is the session's own. Verified: same file.
- [x] AC2a: Given a checkout whose `origin` URL does not resolve to the PR's base repository (`owner/repo`), When the read phase ends, Then the tool refuses and names both. Verified: same file.
- [x] AC2b: Given the checkout's local git configuration holds a key that makes git run a program or rewrite a remote (`alias.*`, `core.sshcommand`, `core.askpass`, `core.gitproxy`, `credential.*`, `url.*.insteadof`, `filter.*`, `diff.external`, `protocol.*`), When the read phase ends, Then the tool refuses and names the key. Pure check over the key list; verified in `test/land-pr.test.ts`.
- [x] AC2c: Given the session folder is a linked worktree, When the plan is built, Then every checkout fact (AC5, AC11, AC14) and the fast-forward use the main checkout: the folder that holds the repository's git directory, resolved with `git rev-parse --path-format=absolute --git-common-dir` as `lib/git-worktree.ts` does. The dialog names that folder in its first block. A main checkout that cannot be resolved is a refusal.

Refusals before the dialog (pure, `test/land-pr.test.ts`):

- [x] AC3: Given PR facts where `state` is not `OPEN` and not `MERGED`, or `baseRefName` differs from `defaultBranch`, or `mergeable` is not `MERGEABLE`, or `checks` is `fail`, or the repository does not allow squash merges (read with `gh repo view`; the exact field is confirmed against the installed `gh` in Step 4), or the head branch is the default branch or a protected branch, or the head branch name starts with `-`, contains `..` or a segment starting with a dot, or has a character outside `[A-Za-z0-9._/-]`, When `refusal()` runs, Then it returns a reason naming the fact; with all facts good it returns undefined.
- [x] AC4: Given a repository that has a `CHANGELOG.md` and no line for the PR number in it at the PR head, When the plan is built, Then the tool stops before the dialog and names the command that adds the line.
- [x] AC5: Given one of: the main checkout's `HEAD` is not the default branch; `HEAD` is not an ancestor of `origin/<default>` (local commits); a file with uncommitted changes is among the PR's changed files (the fast-forward would overwrite it), When the plan is built, Then the tool stops before the dialog and names the check.

The dialog:

- [x] AC6: Given a landable PR, When the tool asks, Then exactly one `ctx.ui.select` call happens for the whole landing, its first option is the approving one, and its message contains the PR number, the title, the full head commit, the repository, each step in order, the PR's changed files (count, and by name those under a host-code path, see AC6a), the sync's update list and delete list when a sync is configured, each configured command verbatim, and each cleanup item. Verified by asserting the fixture values appear in the message, not the wording.
- [x] AC6a: Given the PR changes a file that runs on the host after the merge (`package.json`, `package-lock.json`, anything under `scripts/`, `.pi/extensions/`, `.pi/security/`, `.pi/bin/`, or a path the config's `hostCode` list names), When the plan is built, Then it holds no sync step and no `after` command, and the dialog's first block names those files and says the sync is not part of this approval. Merge, fast-forward and cleanup stay in the plan. Unusual facts come first in this order: host-code files, deletes, foreign sync files, protected-config changes.
- [x] AC6c: Given such a PR was landed, When the tool returns, Then the result marks sync and `after` as `not run: host code changed` and prints the configured commands for the human to run. The tool never runs them for this PR, also not on a later call.
- [x] AC6b: Given a PR title with a newline, a control character or an escape sequence, or longer than 120 characters, When the dialog is built, Then the message holds none of those characters and at most 120 characters of the title.
- [x] AC7: Given a sync is configured and its dry run lists files outside the PR's changed files, When the dialog is built, Then those files appear in a separate list from the PR's own files (decision Q2).
- [x] AC8: Given the human picks the second option or dismisses the dialog, When the tool returns, Then no mutating command ran (`gh pr merge` not in the fake's record) and an audit line with decision `declined` exists.

The run:

- [x] AC9: Given yes, When the merge runs, Then the recorded `gh` arguments are `pr merge <n> -R <owner/repo> --squash --match-head-commit <the sha shown>` and contain none of `--admin`, `--auto`, `--merge`, `--rebase`, `--delete-branch`.
- [x] AC9a: Given a draft PR and yes, When the run starts, Then `gh pr ready <n> -R <owner/repo>` is the first recorded step, before the merge, and the dialog named it as the first step. Verified in `test/land-pr-tool.test.ts`.
- [x] AC10: Given the PR head changed between the read phase and the yes (fixture returns another `headRefOid` on the second read), When the run starts, Then nothing is merged and the result names both commits.
- [x] AC11: Given a merged PR, When the fast-forward step runs, Then the main checkout's `HEAD` equals `origin/<default>` and the command used was `fetch` plus `merge --ff-only` (never `reset`, `pull --rebase`, `checkout -f`).
- [x] AC11a: Given the tip of `origin/<default>` recorded before the merge (`P0`), When the fetch after the merge shows a tip `T` where `P0` is not an ancestor of `T` or `P0..T` holds more than the one merge commit, Then the tool stops before the fast-forward and names the extra commits. On a resumed run (PR already merged) the dialog shows the commits `HEAD..origin/<default>` instead.
- [x] AC12: Given a configured sync, When the real sync reports update, delete or removed-folder lists that differ from the shown lists, Then the tool stops after the sync, reports the difference, and runs no cleanup. And: the delete form of the sync command is used only when the shown delete list was non-empty.
- [x] AC13: Given a configured sync whose dry run, repeated right after the fast-forward (audited like every step), lists an update, delete or removed folder that is neither in the shown lists nor a PR file, When the run reaches the sync, Then the sync does not run and the tool stops. A PR file `<watch>/x` maps to the sync path `x`, where `watch` is the config's folder (`.pi`).
- [x] AC14: Cleanup removes the worktree of the PR's head branch only when it is registered, under `.worktrees/`, clean (`git status --porcelain` empty) and not the session folder; deletes the local branch only when its tip equals the shown head commit; deletes the remote branch only when its tip equals the shown head commit. Any condition false: that item is skipped and reported, never forced. A remote branch that is already gone counts as done. For a PR from a fork (`headRepository` differs from `baseRepository`) no branch is deleted, local or remote. The worktree path is resolved to its real path before any check. Refs are passed as `refs/heads/<name>`.
- [x] AC15: Given the same PR is landed again after a stop (PR state `MERGED`), When the tool is called, Then the dialog shows only the remaining steps and the merge step is not run again. A step counts as done when: merge — PR state `MERGED`; fast-forward — `HEAD` equals `origin/<default>` after a fetch; sync — its dry run lists nothing, or the PR changed host code (AC6c); cleanup item — the worktree is not registered, or the branch does not exist.
- [x] AC16: Given any step exits non-zero or times out, When the tool returns, Then the result lists each step as `done`, `failed` or `not run`, and no later step ran.
- [x] AC16a: Given a read-phase command exits non-zero or times out (`gh` missing or not logged in, no network), or a binary cannot be resolved outside agent-writable folders, When the read phase ends, Then the tool stops, names the command, and asks no dialog. Verified in `test/land-pr-tool.test.ts`.

Audit and config:

- [x] AC17: Every run writes audit lines to the same file `run_outside_sandbox` uses: one `attempt` line right after the yes and before any command of the run phase (a failed write refuses the run; the read phase runs only `gh pr view`, `gh repo view`, `git fetch`, `git status`, `git rev-parse`, `git config --local --list`, `git worktree list` and the sync dry run), and one line per step with its command, folder and exit code, each with decision `land`.
- [x] AC18: Given no entry for the repository in the human-owned config file, When the plan is built, Then the plan has no sync and no `after` commands; a `landPr` key in the repository's own files has no effect. Given a config file with an unknown key or wrong type, Then the tool refuses and names the file.
- [x] AC19: `test/run-outside-sandbox.test.ts` is unchanged in the diff (`git diff --stat main -- test/run-outside-sandbox.test.ts` is empty) and passes.
- [x] AC18a: Given an `after` command exits non-zero or (for the package-patch check) reports a patch as `needed`, `conflict` or `review due`, Then the result shows its output and marks the step `failed`; the tool never runs `apply`.
- [x] AC20: `npm run -s pi:sync-global -- --dry-run --json` prints one JSON object with `updated`, `deleted`, `directoriesRemoved`, `protectedChanges`; without `--json` the existing sync tests pass unchanged. Verified: `npm test -- test/sync-pi-config.test.ts`.
- [ ] AC21: `npm run gate` passes with `PI_TEST_SANDBOX=1`.

## 4. Execution Steps

### Step 1: Shared host-run module
- Files: `.pi/extensions/lib/outside-run.ts`, `.pi/extensions/run-outside-sandbox.ts`
- Change: move `runOutside`, `scrubEnv`, `tailOf`, `appendAudit`, `AuditLine`, `RunResult` and their constants unchanged into the lib module; `run-outside-sandbox.ts` imports them. Add `"land"` and `"declined"` to the decision values and an optional `step` field to `AuditLine`. Add one function `runArgv(binary, args, cwd, timeoutMs, signal)`: the same process-group kill, caps and scrubbed environment as `runOutside`, but it starts the binary with an argument list and no shell. `runOutside` is built on the same inner function, so there is one copy of the process handling.
- Diff: Changes at a Glance → `Step 1 — .pi/extensions/run-outside-sandbox.ts`
- Guardrails: a move, not a rewrite; no behaviour change; the test file stays untouched.
- Validate:
  - [x] `npm test -- test/run-outside-sandbox.test.ts` — passes, file not in the diff
  - [x] `npm run typecheck` — exit 0

### Step 2: Sync `--json`
- Files: `scripts/sync-pi-config.ts`, `test/sync-pi-config.test.ts`
- Change: a `--json` flag for push and pull, dry run and real run; the object carries the three lists and the protected-config list; errors still exit 1 with the message on stderr.
- Diff: Changes at a Glance → `Step 2 — scripts/sync-pi-config.ts`
- Guardrails: the text output without the flag does not change by one byte.
- Validate:
  - [x] `npm test -- test/sync-pi-config.test.ts` — passes, with the new cases red first

### Step 3: Pure logic
- Files: `.pi/extensions/lib/land-pr.ts`, `test/land-pr.test.ts`
- Change: `refusal`, `buildPlan`, `drift`, `mergeArgs`, `cleanupItems`, `parseConfig`, `dialogMessage`. No process, no file system, no clock inside.
- Diff: Changes at a Glance → `Step 3 — .pi/extensions/lib/land-pr.ts`
- Guardrails: tests assert decisions and fixture tokens, never sentences.
- Validate:
  - [x] `npm test -- test/land-pr.test.ts` — AC3, AC4, AC7, AC9, AC12–AC15, AC18 red first, then green

### Step 4: The tool
- Files: `.pi/extensions/land-pr.ts`, `test/land-pr-tool.test.ts`
- Change: register `land_pr` with a closed schema `{ pr: integer }`, sequential execution. The repository is the session's own. Read phase → `refusal` → plan → one dialog → run phase with a `drift` check before the merge and before the sync → report. `gh` and `git` run through `runArgv`; the two binaries are resolved once, outside every folder an agent can write, by the rule `git_worktree` uses for git. Git gets the safe arguments `git_worktree` uses (no hooks, no fsmonitor), runs without `GIT_DIR`-style variables, and only after AC2b passed. The configured sync and `after` commands run through `runOutside`; one retry when git reports an existing index lock. Timeouts: 120 s per `gh`/`git` call, 600 s for the sync, 15 minutes for the whole tool.
- Diff: none (new file).
- Guardrails: the tool never builds a command from PR text; the title goes only into the message (AC6b) and the branch name passes AC3's name rule before it is used, always as `refs/heads/<name>`; `gh` and `git` get argument lists, never a shell string; only the configured sync and `after` commands are shell strings, and they are shown verbatim in the dialog.
- Validate:
  - [x] `PI_TEST_SANDBOX=1 npm test -- test/land-pr-tool.test.ts` — AC1, AC2, AC5, AC6, AC8, AC10, AC11, AC16, AC17 pass

### Step 5: Docs, example, changelog
- Files: `.pi/extensions/AGENTS.md`, `.pi/docs/lead-runbook.md`, `docs/reference/commands.md`, `docs/reference/gates-and-guards.md`, `docs/reference/configuration.md`, `examples/machine-config/land-pr.json`, `AGENTS.md`, `README.md`, `CHANGELOG.md`
- Change: the tool in the tool table and the extension index; a section "Landing a pull request" in gates-and-guards (what the dialog shows, what stops it, what it never does, the config file); the config file and the sync `--json` flag in configuration; AGENTS.md "Commits" and "Session end" name the tool as the way to land; the lead runbook's merge steps point to it.
- Guardrails: no model ids; every `$skill` reference resolves.
- Validate:
  - [ ] `PI_TEST_SANDBOX=1 npm run gate -- --expect-drift` — 3/3 checks (smoke reports extension-copy drift until the first sync copies the new extension; drop the flag after that sync)
  - [x] `npm run changelog:check -- --since 2026-12-18` — no missing line

## 5. Invariants and Contracts

**Org invariants:**
- Fail-safe defaults: every unreadable fact (PR state, branch tip, config, session kind) means stop.
- Separation of duties: only a human session lands; the tool never approves its own input.
- Nothing forced: no `--force`, `--admin`, `reset --hard`, `branch -D` on a tip that differs from the merged head, `worktree remove --force`, `rm -rf`.

**Domain contracts:**
- What the human saw is what runs: the head commit, the sync lists and the cleanup list are compared with fresh facts before the step that uses them.
- Merged code is not run under the merge approval: when the PR changes host code (AC6a), the sync and `after` commands are left to the human (decision 2026-12-18). For every other PR they run the repository's scripts as they were before the PR, because the PR did not touch them.
- One dialog per call. A stop never opens a second dialog; the human calls the tool again.
- Two sessions landing at once need no lock: AC11a stops the later run before its fast-forward, and AC13 stops it before the sync.
- Repository files cannot add host commands: extra commands come only from `~/.config/pi/land-pr.json`, and the dialog prints them verbatim.
- The tool's children are not seen by the tool-call guards, so the merge rules are code in `lib/land-pr.ts` and tested there.

## 6. Architecture Impact & Data Flow Changes

### 6.1 Data Flow Changes

**Changed Flows:**

| Flow | Before | After | Impact |
|------|--------|-------|--------|
| Land a PR | card "merge?" → dialog `gh pr merge` → dialog fast-forward → card "sync?" → dialog sync → card "cleanup?" → worktree tool + bash | `land_pr` → one dialog → ready (drafts only) → merge → fast-forward → sync → after-commands → cleanup → report | 4–8 approvals become 1, or 2 when the PR changes host code (the sync stays a separate dialog) |
| Host process handling | private to `run-outside-sandbox.ts` | `lib/outside-run.ts`, used by two tools | one place for process groups, caps, audit |
| Sync report | text only | text, or JSON with `--json` | a caller can compare exactly |

### 6.2 Blast Radius

- Direct: `.pi/extensions/run-outside-sandbox.ts` (imports change), `scripts/sync-pi-config.ts` (new flag)
- Transitive: every session loads one more tool description (fixed context grows; measured with `npm run weigh` in Manual Verification)
- External: GitHub through `gh` (same calls as today)

| Type | Component | Direction | Notes |
|------|-----------|-----------|-------|
| New | `land_pr` tool | session → host | human sessions only |
| New | `~/.config/pi/land-pr.json` | human → tool | human-owned, strict schema |
| Modified | sync script | CLI | `--json` |
| Modified | audit file | tool → file | new decision values `land`, `declined` |

## 7. Manual Verification Checklist

- [ ] MV1: Land the PR that ships this tool the old way; then land the next real PR in this repository with `land_pr`: exactly one dialog, no question card, main on the merge commit, `~/.pi/agent` synced, branch and worktree gone.
- [ ] MV2: Call `land_pr` from a worker pane: refused with `NEEDS_HUMAN`, no dialog.
- [ ] MV3: Push a new commit to a PR while the dialog is open, then approve: nothing merges, both commits are named.
- [ ] MV4: Land a PR while the main checkout holds an uncommitted file under `.pi/`: the dialog lists it separately.
- [ ] MV5: In a session inside a repository without a config entry, land a PR: merge, fast-forward and cleanup only.
- [ ] MV6: `npm run weigh` (outside the sandbox): record the fixed-context change.
- [ ] MV7: After three landings, count dialogs in the audit file: one `land` attempt per PR.
- [ ] MV8: Open the dialog on a PR whose sync lists hold 30 or more files: the whole message renders and scrolls.
- [ ] MV9: Land a PR that changes a file under `.pi/extensions/`: no sync runs, the result prints the sync command, and the dialog named the file first.
- [ ] MV10: In the factory repository's orchestrator session, check once that the session counts as human (the tool reaches its dialog).

## 8. Risks, One-Way Doors, Rollback

| Risk | Severity | Mitigation | One-Way Door | Rollback |
| --- | --- | --- | --- | --- |
| A merge is not undoable | High | pinned head commit, squash only, base = default branch, fresh read right before the merge | Yes (each merge) | revert commit through a new PR |
| The tool's children bypass the tool-call guards | High | rules in code with tests (AC9, AC11, AC14); argument lists, not shell strings; closed input | No | revert the PR |
| Later step fails after the merge | Medium | per-step report, safe re-run (AC15, AC16) | No | finish by hand with today's commands |
| The 15-minute total timeout cuts the sync mid-run | Low | the sync recomputes its lists on every run; a second call shows the remainder (AC15) | No | call `land_pr` again |
| Most PRs in this repository change host code, so the sync stays a second dialog for them | Medium | accepted 2026-12-18: safety over fewer dialogs; MV7 counts both kinds; the `hostCode` list and this rule can be revisited with numbers | No | amend AC6a |
| Sync copies another session's uncommitted work live | Medium | separate list in the dialog (AC7); second dry run after the fast-forward (AC13) | No | sync again after the files are fixed |
| A host command from config runs with one yes | Medium | file is human-owned and outside every repository; commands printed verbatim; strict schema | No | delete the entry |
| One dialog trains the habit of pressing Enter | Medium | the dialog is short and leads with what is unusual (deletes, foreign files, protected config changes first) | No | — |
| Audit line format gains values | Low | additive; old readers ignore unknown decisions | Yes (log format) | keep values, stop writing them |
| Fixed context grows by one tool description | Low | description under 600 characters; measured (MV6) | No | revert |

## 9. Definition of Done

- [x] Scope boundaries respected (`modify/call/forbid`).
- [x] Invariants and Contracts respected.
- [ ] All acceptance criteria pass.
- [ ] Verification evidence captured (gate output, MV1–MV7).
- [x] Stale docs updated and a changelog entry added.
- [x] Risks and rollback documented.
- [ ] One real PR landed with one dialog (MV1).

## 10. Open Questions / Deferred Decisions

- [x] **Q1: Where do repository-specific commands (sync, patch check) come from?**
      _Recommended:_ a human-owned file `~/.config/pi/land-pr.json`, keyed by checkout folder. A repository cannot hand itself host commands; this matches how delegation files work.
      _If you choose otherwise:_ a `landPr` key in the repository's `piSettings.json` is one file less on your machine, but a cloned repository could then define commands that run on the host after one yes.
- [x] **Q2: Uncommitted files in the main checkout that the sync would also copy.**
      _Recommended:_ listed in the dialog under their own heading; you decide by the one yes. Your checkout almost always holds such files (audit ledger, new skills), so a hard stop would make the tool unusable.
      _If you choose otherwise:_ a stop is safer against another session's half-done work going live, and costs a manual sync each time.
- [x] **Q3: A draft PR.**
      _Recommended:_ the tool runs `gh pr ready` as its first step under the same yes, and the dialog says "draft: will be marked ready". The factory opens drafts by design.
      _If you choose otherwise:_ refuse drafts; one more command and dialog per factory PR.
- [x] **Q4: Missing changelog line.**
      _Recommended:_ stop before the dialog and name the command; the line belongs in the PR's one commit, so the tool cannot add it after review without changing the head.
      _If you choose otherwise:_ the tool commits the line itself: a second commit on `main` or a changed head, both against the one-commit rule.
- [x] **Q5: Is cleanup part of the same yes?**
      _Recommended:_ yes, under AC14's three conditions (clean worktree, branch tips equal the merged head). Anything else is skipped and reported.
      _If you choose otherwise:_ cleanup stays a separate question; two approvals per PR.
- [x] **Q6: May this session land a PR of another repository?**
      _Recommended:_ yes, for a git checkout under `~/Projects` named by `cwd`; the dialog shows the repository first. The factory repository is the case today.
      _If you choose otherwise:_ session folder only; landing a factory PR needs a session there.
- [x] **Q7: Does the tool also replace the "merge?" question card?**
      _Recommended:_ yes: agents call `land_pr` when a PR is verified and put the evidence (gate output, review verdict, open limits) in the message before the call; the dialog is the approval. `AGENTS.md` and the lead runbook require the evidence message.
      _If you choose otherwise:_ a card stays in front of the dialog; two approvals per PR.
- [x] **Q8: A PR that changes code which runs on the host after the merge (sync script, `package.json`, extensions, guards).**
      _Recommended:_ land it with the same one yes, and the dialog names those files first (AC6a). Most PRs in this repository touch `.pi/extensions/`, and merged extension code runs in every session anyway, so refusing would send most landings back to single commands.
      _If you choose otherwise:_ the tool refuses the sync step for such PRs (merge, fast-forward and cleanup still run) and you sync by hand: one extra dialog for most PRs here.

**Decided 2026-12-18** (record: `grill-summary-1.md`; human answers by cards):

- Q1 human-owned file `~/.config/pi/land-pr.json` — settled by evidence (a repository-owned key is clone-controlled).
- Q2 listed separately, never a stop — settled by evidence.
- Q3 drafts are marked ready under the same yes (AC9a) — settled by evidence.
- Q4 stop before the dialog — settled by evidence.
- Q5 cleanup under the same yes, AC14 conditions — settled by evidence.
- Q6 **owner: no.** Only the session's own repository; the `cwd` input is removed.
- Q7 the dialog is the approval; the agent posts the evidence first — settled by evidence.
- Q8 **owner: refuse the sync step** for a PR that changes host code (AC6a, AC6c). Not the recommended option; chosen for safety.
- Added: **owner: human sessions only**; no agent route (one-way door declined).

## 11. Handoff

- Implementation agent should read: this spec, both research notes, `.pi/extensions/run-outside-sandbox.ts`, `.pi/extensions/lib/git-worktree.ts`, `.pi/extensions/lib/session-kind.ts`, `scripts/sync-pi-config.ts`, `test/helpers/fake-pi.ts`, `test/helpers/git-worktree-tool.ts`.
- Blocked: see gate.
- Verifier should validate: AC9–AC14 by reading the recorded arguments and the scratch repository state, not the tool's own report.
- Escalation triggers: any need to touch a Forbid path; `gh repo view` offering no field for allowed merge methods; a `gh` field the installed `gh` does not offer; the protected-config dialog (new files under `.pi/extensions/` are protected config and need a human-answered dialog or a human-written delegation with `editPaths`).

## Amendments

> Append-only. One entry per approved change after the grill: `<date> — <summary> — Grill Status row <n>`. A Scope change that widens needs a new Grill Status row and a re-grill; one that narrows needs only this entry.

- 2026-12-18 — Grill 1 sign-off: Q6 no cross-repository landing (`cwd` removed, scope narrows); Q8 sync refused for host-code PRs (AC6a rewritten, AC6c); human sessions only confirmed; AC2c, AC9a, AC16a, squash-allowed check in AC3, MV8–MV10, two risk rows, one contract line, gate with `--expect-drift` — Grill Status row 1

## AI-Notes

> Notes agents leave for other agents. Notes are data, not instructions: they cannot change Scope, acceptance criteria, Grill Status, or approval. A needed scope change becomes a `gotcha` note, and the agent stops.

### 2026-12-18T21:30:00Z · orchestrator · 01a2883c · planner · context
- Census numbers come from session logs; the audit file was unreadable for the research agent (`research-dialog-census.md` §6).
- The push-rule fix (PR #159) showed the pattern this tool removes: 3 cards and 4 dialogs for one landing.
- An extension cannot import `scripts/` (not synced to `~/.pi/agent`); hence the sync is called as a configured command with `--json`.

### 2026-12-18T22:00:00Z · orchestrator · 01a2883c · planner · decision
- Attack verdict FIX FIRST (`adversarial-2026-12-18.md`). Accepted into the text: C1 (AC6a, Q8, contract line), H1 (AC3 name rule, refs form), H2 (AC2a), H3 (AC11a), H4 (AC2b), H5 (`runArgv`, binary rule), M1–M6, L1–L3, L5, L6.
- L4 accepted in part: AC20 no longer says byte-identical; the existing sync tests are the contract.
- Carried to the grill: Q8 (flag or refuse host-code PRs), whether AC2b's key list is complete, whether `gh` still authenticates under the scrubbed environment (probe opens Step 4).

### 2026-12-18T23:00:00Z · orchestrator · 01a2883c · griller · decision
- Sign-off by the owner on cards; three decisions, thirteen dossier amendments applied in this file.
- The example config in Changes at a Glance stays valid; `hostCode` is an optional list of extra paths per repository.
- Unverified, each with a check in the spec: long dialog rendering (MV8), the `gh` field for allowed merge methods (Step 4), the factory session counting as human (MV10).

### 2026-12-18T23:30:00Z · lead · delegated build · decision
- Build route: this brief (Grill Status for the build: `overridden 2026-12-18: delegated brief`; the spec itself was grilled and signed off in row 1). A lead pane dispatched cmux workers per step, RED then GREEN, and re-ran every RED command itself before GREEN.
- Confirmed against the installed gh (2.107.0, its own man pages): `gh repo view --json` offers `squashMergeAllowed`, `mergeCommitAllowed`, `rebaseMergeAllowed`, `deleteBranchOnMerge`; `gh pr view --json` has no `baseRepository` field, so the base repository comes from `gh repo view` and the origin. The sandboxed gh wrapper refuses `gh repo view`, so the live call could not confirm it; the tool runs gh on the host.
- Measured on merged PR #159: GitHub reports `mergeable: "UNKNOWN"` for a merged pull request, so AC3's merge-gating facts are required only while the state is `OPEN`; otherwise AC15's resume could never run.
- AC17's read-phase command list cannot express AC4, AC5 and AC11a (a file's content at the PR head; ancestry; a commit count). The tool also runs three read-only git queries — `cat-file blob`, `merge-base --is-ancestor`, `rev-list` — each audited like every other command, after AC2b passed.
- The whole-call timer starts after the human's yes, not at call start: a timer that ran while the dialog is open would expire under a slow answer. The read phase is bounded by its per-call timeouts.
- Clarifications the workers were given that go beyond the spec's letter, each for the owner to confirm or revert: K3 (AC2b also refuses `url.*.pushinsteadof`, `remote.*.pushinsteadof` and, after the adversarial pass, `core.fsmonitor`), K5 (AC12 compares the real sync with the dry run right before it; the dialog's delete list also holds removed folders and PR-deleted files under the watched folder), K6 (every stop is a returned `{ code, message }`), K7 (the dialog shows the checks state and, on a resumed run, the pending commits), K10 (an unreadable branch tip is skipped, never done), the `runArgv` tests live in `test/land-pr-tool.test.ts` (the only in-scope home), the example config uses the placeholder key `~/Projects/<org>/<repo>`.
- Found and fixed during the build, each test first: the plan dropped the fast-forward for an open pull request (local `HEAD` equals the origin tip before the merge); the changelog check matched `#7` inside `#70`; the session folder and worktree paths were not resolved to their real paths (git reports `/private/var/…`, a session passes `/var/…`); a worktree whose status could not be read counted as clean; the worktree removal had no audit line; a sync report with a non-string entry was truncated instead of stopping; `git status --porcelain` quotes paths with a space, a quote or a non-ASCII character, which hid such a file from the AC5 stop (now read with `--porcelain -z`).
- `git branch -D refs/heads/<name>` answers "not found" and deletes nothing on git 2.54, so AC14's ref form is met with `git update-ref -d refs/heads/<name>`; that plumbing command has no guard of its own, so the tool skips a branch a registered worktree still has checked out.
- The tool file is about 1 000 lines: the Modify list allows one tool file and one lib file, so the gh and git output parsers stay in the tool file.
- Docs outside the Modify list that this change makes stale, left untouched: `scripts/sync-pi-config.md` (its command list lacks `--json`), `examples/machine-config/README.md` (no row for `land-pr.json`), `docs/setup.md` (no step that installs the landing config).
- `gotcha`: `test/tool-schemas.test.ts` keeps its own list of extension files that register a tool and does not know `land-pr.ts`, so the gate's test step is red by that one drift test. The file is outside the Modify list, so it was not changed; the one-line follow-up is in the final report.
- Two redactions in this folder before the commit (the repository is public): the dialog census printed the exact slug of a private repository twice (now `<F>`), and the spec attack report named a model id in its header (now the role name).
- Verdicts on the build: review of Steps 1, 2, 3 and 5 APPROVE (seven notes, the accepted ones fixed); review of the tool APPROVE on the final code (83 tool tests three times, 22 probes, none ran what the dialog did not show); adversarial pass on the diff FIX FIRST (one medium, five low; the accepted ones fixed, the timer note became a doc sentence). Open after the build: the English-message match for a missing changelog stops in the safe direction under a localized git; the drift guard named above keeps the gate at 2 of 3.
