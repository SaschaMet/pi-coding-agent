# Research note — `land_pr` tool (working name)

Research only, 2026-12-18. Repo P = P/.
Citations are `file:line` inside P. Census input: `$TMPDIR/pi-reports/dialog-census.md` (read first, as instructed).

## 1. How a host-side tool is built here

### run_outside_sandbox (.pi/extensions/run-outside-sandbox.ts)

- Registration: `pi.registerTool` with a TypeBox schema, `additionalProperties: false`, `executionMode: "sequential"` (`run-outside-sandbox.ts:649-681`). Dedup via `Symbol.for` marker on the pi object (`:375-381`); shadowed-copy guard `isShadowedProjectCopy` (`:374`).
- Dialog: `ctx.ui.select(message, [ALLOW_ONCE, DECLINE])` (`:572`). The approving option comes first — "The approving option first: Enter approves" (`:569-571`); `ALLOW_ONCE = "Allow once"`, `DECLINE = "No"` (`lib/cmux-orchestrate.ts:392-393`). No dialog timeout; a dismissal (`undefined`) is a refusal ending `NEEDS_HUMAN` (`:574-580`). Same shape in the `--no-sandbox` startup question (`sandbox-bash.ts:634`) and config-write-guard (`config-write-guard.ts:216-247`).
- Human-session check: `sessionCanDialog(ctx)` = `ctx.hasUI && !isSubagentContext(ctx) && !isAgentStartedEnv(process.env)` (`:369-371`). The stronger proof `isHumanSession(sessionFacts(pi, ctx))` (`lib/session-kind.ts:74-98`) gates `approve_outside` (`run-outside-sandbox.ts:768-771`). Fail-safe: every unreadable fact means "agent" (`session-kind.ts:1-2`).
- Audit: `appendAudit(line)` writes JSONL to `auditFile()` (`:182-185`; path `lib/delegations.ts:87-88`, env override `PI_RUN_OUTSIDE_AUDIT`). `AuditLine` fields: `v, phase (attempt|result|refusal|dry-run|grant), at, command, cwd, reason, decision, delegationId?, skill?, approvalId?, approver?, worker?, exitCode?, timedOut?` (`:74-89`). The attempt line must land before the command runs — an audit failure refuses the run (`:690-697`). A session entry mirrors every decision via `pi.appendEntry("run-outside-sandbox", {...})` (`:717-725`).
- Timeout: default 600 s, schema range 1..1800 (`:43`, `:665`); the child leads its own process group (`detached: true`, `:222-227`), a timeout or abort kills the whole group SIGTERM then SIGKILL after 1 s (`:249-263`).
- Output cap: 16 MiB stream cap kills the group (`:45`, `:315-319`); the model-facing text keeps only the last 64 KiB per stream with a truncation marker (`:46`, `tailOf` `:187-197`).
- Route order in a human session: outright refusals (store names, unsandboxed agent launch), then a loaded skill's `pi-permissions.json` (`matchActiveSkillGrant`, `:547-550`), then the dialog — delegation files are never read on the interactive route (`:562-566`). Census confirms: 67/67 dialogs, 0 skill/delegation/approval routes (`dialog-census.md` §1, §3).

### git_worktree (registered in .pi/extensions/sandbox-bash.ts:528-566; logic in .pi/extensions/lib/git-worktree.ts)

- Host-side tool with a closed verb set: `action: "add" | "remove"` only, unknown fields refused (`lib/git-worktree.ts:216-238` `parseParams`, `PARAM_KEYS` `:14`).
- Refusals: while a sandboxed bash command runs (`sandbox-bash.ts:544`); a subagent session (`:546-548`); git binary must be found outside writable folders (`:549-550`).
- Path/branch validation: branch must match `WORKTREE_BRANCH = /^(handsoff|hill-climb|factory)(\/(?!\.)[A-Za-z0-9._-]+)+$/` (`lib/git-worktree.ts:7`, `checkBranch` `:206-214`); path must not contain `..`, must sit inside the main checkout's `.worktrees/` folder, target must not exist, parent chain must be real folders, swap-during-run rechecked by realpath (`execute` `:467+`). Git runs with `SAFE_GIT_ARGS = ["-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null"]` (`:10`) and a 120 s timeout (`:13`), env stripped of `GIT_DIR`/`GIT_WORK_TREE`/`GIT_COMMON_DIR`/`GIT_INDEX_FILE` (`:472-475`).
- Worktree removal (`:523-535`): target must be a registered worktree, under an allowed `.worktrees` folder, not the folder the session runs in; shared links (`node_modules`, `.pi/npm`, `SHARED_DIRS` `:263`) are unlinked first and relinked if git refuses the remove.
- Git-pointer integrity checked before any git command: `checkGitPointers` (`:100-105`).

### Reusable helpers for a new tool

- Human proof: `lib/session-kind.ts` — `isHumanSession`, `sessionFacts`, `leadEvidence` (`:45-98`).
- Audit append: the `appendAudit`/`AuditLine` pattern (`run-outside-sandbox.ts:74-89,182-185`) and `auditFile()` (`lib/delegations.ts:87`). Note: `appendAudit` itself is NOT exported — only `SECRET_ENV_PATTERNS` and the default export are (`run-outside-sandbox.ts:54,373`); the spawn helper `runOutside` (`:213`) and `scrubEnv` (`:168`) are also module-private. A new tool must extract or duplicate them.
- Spawn helper: `runOutside` (`:213-345`) is the pattern (process group, scrubbed env with `PI_AGENT_SPAWNED=1` `:168-180`, caps).
- Protected-branch policy: `lib/protected-config.ts` — `PROTECTED_CONFIG_ENTRIES` (`:5-22`), `protectedConfigEntry` (`:31`), `within` (`:56`).
- Worktree removal: `lib/git-worktree.ts` — `runGitWorktree` (`:459`) is exported and reusable for the cleanup step.
- Dialog constants: `ALLOW_ONCE`/`DECLINE` (`lib/cmux-orchestrate.ts:392-393`).
- Path helpers: `lib/extension-helpers.ts` — `isShadowedProjectCopy` (`:167`), `resolvePathWithRealAncestor` (`:59`).
- Subagent check: `isSubagentContext` (`lib/delegations.ts:361`).

Open questions for the spec:
- Export `runOutside`/`scrubEnv`/`appendAudit` from a lib module, or duplicate? (Today they are private to `run-outside-sandbox.ts`.)
- Does `land_pr` write its own audit file, or append to the existing `run-outside-sandbox.jsonl`?
- One dialog via `ctx.ui.select` with the approving option first — confirm the exact option list and whether a second "show details" surface is needed for the sync lists.

## 2. Guards a new host-side tool must still pass — or must enforce itself

- Security guard (`security-guard.ts:71-101`) evaluates `tool_call` events, but command-string checks only run for `SHELL_TOOLS = {bash, powershell, run_outside_sandbox}` (`guard-core.ts:36`, `:1877-1883`). A new tool `land_pr` is not a shell tool, so its spawned `gh`/`git` child processes are invisible to it. The push rule (`pushDecision`, `guard-core.ts:555-615`; protected branches `main, master, production, release/*`, `policy.ts:76`) only inspects bash tool calls.
- gh policy (`.pi/security/gh-policy.ts`): the sandboxed gh wrapper refuses `gh pr merge` outright — "run it through run_outside_sandbox" (`:264-266`), also the REST merge endpoint (`:237-240`) and `pr review --approve` (`:267-269`); tests `test/gh-policy.test.ts:213-219`. The flag table for `pr merge` exists (`gh-policy.ts:70`) but is unreachable in the sandbox. The gh guard is a nono exec intercept inside sandboxed bash only (`gh-guard-cli.ts:1-3`).
- config-write-guard (`config-write-guard.ts:30`, `guardedHits` `:139-176`) only sees `write`/`edit`/`ast_grep_replace`/`lsp_navigation` tool calls. A host tool writing files through fs bypasses it.
- The audit gate for skills (`skill-audit-gate.ts:40`, `:322-369`) only sees tool calls against skill paths; child processes bypass it.
- Conclusion: yes, a tool that spawns `gh`/`git` itself bypasses all of these guards. The tool must therefore enforce in its own code:
  - merge only `--squash` (never `--merge`/`--rebase`);
  - always `--match-head-commit <sha>` with the sha read immediately before the merge (the orchestrator-mandate spec designs exactly this: `docs/specs/orchestrator-mandate/spec-orchestrator-mandate.md:619` — "The runner appends `--match-head-commit <headRefOid>`... a head that moved after the check makes the merge fail");
  - never `--admin`, never `--auto`, never force;
  - base branch must be the repo's default branch (read via `gh repo view --json defaultBranchRef` or `git symbolic-ref refs/remotes/origin/HEAD`);
  - PR must be merge-ready: `state == OPEN`, `mergeable`, not draft, review passed — the repo has NO existing code that checks `mergeable`/`reviewDecision` (only `mergedAt` in `scripts/changelog-line.ts:93` and a `headRefOid` stub in `test/visual-diff.test.ts:276`); the mandate spec's `lib/mandate.ts` does not exist (unverified: never implemented — `ls .pi/extensions/lib/mandate.ts` finds nothing).

Open questions:
- Should `land_pr` route its commands through `run_outside_sandbox` (keeping the audit + guards) or spawn directly (faster, but the guards see nothing)? The census shows the owner already bundles steps into scripts behind one dialog (`dialog-census.md` §5 root cause 2).
- Where does the "never force / squash only" policy live so it is tested once (a lib module like `gh-policy.ts`)?

## 3. Sync script (scripts/sync-pi-config.ts)

- Dry run reports text only: `Would update files (n):` / `Would delete files (n):` / `Would delete folders` with `  - <path>` lines (`:782-801`); "No changes." when empty (`:803-809`). There is no JSON/machine-readable CLI output. BUT the core function is exported: `syncManagedPiDirectory(mode, local, global, {dryRun})` returns `{updated, deleted, directoriesRemoved}` (`:616-697`) — a caller can import it and get exact lists without parsing text.
- `--allow-delete` rule: a push without `--dry-run` and without `--allow-delete` runs an internal dry-run preview; if any file or folder would be deleted it prints the list and throws — "rerun with --allow-delete" (`:740-753`). `--allow-delete` is rejected for pull (`:153-155`).
- "Protected config changes" list: push-only, printed before the change summary, one line per file, via `protectedConfigChanges(result, agentDir)` (`:766-774`, `:699-712`; matcher `lib/protected-config.ts:31`).
- Exit codes: any thrown error sets `process.exitCode = 1` (`:826-830`); success is 0. The `--allow-delete` gate throws, so exit 1.
- Comparing shown dry run with the real run: call `syncManagedPiDirectory` with `dryRun: true`, capture `{updated, deleted, directoriesRemoved}`, then run the real push and compare the three arrays; stop when they differ. Note the real run also copies `SYSTEM.md -> CLAUDE.md` (`copySystemMdToClaudeMd`, `:96-127`) which the dry run reports separately (`:812-819`).
- Known gap near line 539: `isPreservedTargetOnlyRelativePath` returns true for every path under `extensions/<dir>/` on push (`:539-540`), so files inside an existing `extensions/<dir>/` folder on the global side are NEVER deleted by a push — only whole managed extension directories are pruned (`pruneLocalExtensionDirectoriesThatExistGlobally`, `:455-487`, marker `.pi-managed` `:64`). A stale file inside a kept extension dir survives every sync.
- Security policy check runs before push: `checkSecurityPolicy` (`:714-724`).

Open questions:
- Does the tool import `syncManagedPiDirectory` (in-process, exact lists) or spawn the CLI (text parsing)? Import is cleaner but couples the extension to `scripts/`.
- Should the tool refuse to sync when `git status` shows uncommitted changes under `.pi/` (see §7 risk 2)?

## 4. PR state, mergeability, changelog helpers, AGENTS.md rules

- Existing `gh pr view --json` uses: `scripts/changelog-line.ts:87-100` (`mergeDate`: `--json mergedAt -q .mergedAt`, throws when not merged); `scripts/changelog-check.ts:17` (`pr list --state merged`); a `headRefOid` stub in `test/visual-diff.test.ts:276` (visual-diff skill, code not read — task rule). No code checks `mergeable`, `reviewDecision` or `state` today. The orchestrator-mandate spec (`docs/specs/orchestrator-mandate/spec-orchestrator-mandate.md:619`) designs `--json url,labels,files,changedFiles,headRefOid,baseRefName` but is unimplemented.
- Changelog helpers: `scripts/changelog-line.ts` — `hasEntry` (`:22`), `insertEntry` (`:27`), `mergeDate` (`:87`), `repoFromRemote` (`:103`); format `- #<n> — <title>. <what changed>` under `## YYYY-MM-DD` (`:6-9`). `scripts/changelog-check.ts` — `missingEntries` (`:20`). npm scripts `changelog:line`, `changelog:check` (`package.json:18-19`).
- AGENTS.md rules a landing must honour:
  - never commit on `main`; land through a PR, squash; the graphify git hook can leave a stale git index lock file in the git metadata folder; check `git status` after each commit (`AGENTS.md:38`).
  - every PR adds one changelog entry; `changelog:check` runs before a merge (`AGENTS.md:39`).
  - stash rules: named refs only, restore as its own command (`AGENTS.md:40`).
  - session end: main checkout on `main` and clean; remove the merged branch and its worktree; no stashes or scratch files left (`AGENTS.md:41`).
  - package patches: after `pi:sync-global`, run `npm run pi:package-patches -- check` (`AGENTS.md:35`).

Open questions:
- Should `land_pr` add the changelog line itself (it has the PR number and title from `gh pr view`), or only check it (`changelog:check`) and stop when missing?
- Which fields exactly: `number, title, url, state, mergeable, reviewDecision, headRefOid, baseRefName, isDraft`?

## 5. P-only or generic?

- Repo-specific steps: the sync (`scripts/sync-pi-config.ts`, npm `pi:sync-global` `package.json:25`) and the package-patches check (`package.json:17`, `AGENTS.md:35`) exist only in P. Merge, ff, worktree removal and branch deletion are generic.
- Existing per-repo settings file: `piSettings.json` at a repository's top folder — read by `hindsight-repo.ts:11` with a size cap and regular-file check (`:12-13`, `:36-44`); documented in `docs/reference/configuration.md:232-239`. P ships `{"useMemory": true}`. `.pi/settings.json` is pi's own config and is protected config (`lib/protected-config.ts:12`) — not the place for tool settings.
- Pattern for another repo: read an optional per-repo config (e.g. a `landPr` key in `piSettings.json`, or a new file) that names the sync command (or `null`), the package-patches command (or `null`), and the default branch. Landing in a repo without sync needs: skip the sync step, keep merge + ff + cleanup, and the changelog rule only if the repo has a `CHANGELOG.md`.

Open questions:
- New key in `piSettings.json` vs a new per-repo file? (`piSettings.json` is cloned-repo-controlled — `configuration.md:239` warns about that; a `landPr` key would let a cloned repo configure its own landing.)
- Should the tool refuse to run when no per-repo config exists (P-only default), or infer from the presence of `scripts/sync-pi-config.ts`?

## 6. Tests and drift guards

- Harness: `test/helpers/fake-pi.ts` — `createFakePi` (tools/commands/handlers maps, `:33-113`), `createFakeUi` (`select` is a `vi.fn`, `:120-139`), `asExtensionAPI` (`:117-119`).
- `run_outside_sandbox` tests: `test/run-outside-sandbox.test.ts` (1417 lines) — fake pi + fake UI, env overrides `PI_DELEGATIONS_DIR`/`PI_RUN_OUTSIDE_AUDIT`/`PI_OUTSIDE_APPROVALS_DIR` (`lib/delegations.ts:83,88`; `lib/outside-approvals.ts:42`), fixtures under `~/.pi-sandbox/<random>` (`:44-60`).
- `git_worktree` tests: `test/git-worktree-tool.test.ts` (482 lines) + `test/helpers/git-worktree-tool.ts` (real git in a scratch repo, `run`/`add`/`git` helpers `:17-30`).
- Guard launcher: `test/helpers/guard-launcher.ts` — `runLauncherWithCli` runs a guard CLI copy with a controlled checker (`:11-24`).
- Policy tests: `test/gh-policy.test.ts` (469 lines, pure functions).
- Sync tests: `test/sync-pi-config.test.ts` (1948 lines) + `test/helpers/sync-pi-config.ts` (`runSyncScript` spawns tsx with `HOME`/`PI_CODING_AGENT_DIR` overrides, `:12-24`).
- Drift tests a new tool must satisfy:
  - `test/extensions-index.test.ts:11-24` — every `.pi/extensions/*.ts` file needs a bullet in `.pi/extensions/AGENTS.md` (hard test).
  - `test/gate-docs.test.ts:8-13` — `npm run gate` documented in `README.md`, `docs/reference/commands.md`, `scripts/AGENTS.md`, `AGENTS.md`; other string checks on `gates-and-guards.md`.
  - `test/docs-model-drift.test.ts:17-18` — reads `docs/reference/`, `examples/machine-config`, `.pi/SYSTEM.md`, `README.md` for model names.
  - The tool table in `docs/reference/commands.md:213-229` lists every added tool (`git_worktree` `:220`, `run_outside_sandbox` `:222`) — no hard drift test enumerates it, but AGENTS.md "Docs and examples move with the code" binds the change.

Open questions:
- Does the new tool's test need the sandbox-only gate (`PI_TEST_SANDBOX=1`, `AGENTS.md` Verification) — likely yes if it spawns real git/gh.

## 7. Risks (each with evidence)

1. Merge succeeds but a later step fails. State left: PR merged on GitHub, main checkout not fast-forwarded, sync not run, branch/worktree not removed. Evidence: census PR 158 — merge exit 1, retry exit 0, then ff + sync as separate dialogs (`dialog-census.md` §2, Dec 18). Resume = re-run remaining steps; each step must check current state first (is the branch already merged? is main already ff'd?) so a retry is safe. The tool must report exactly which steps completed.
2. A second session's uncommitted work in the main checkout gets synced live. The sync copies the project `.pi/` as-is (`syncManagedPiDirectory` reads files directly, `scripts/sync-pi-config.ts:616-697`; no git-status check anywhere in the script). The task states this happened on 2026-12-18 (sync copied another session's uncommitted skill files); the census records sync approvals on Dec 17 13:34 and Dec 18 17:12, 20:11 (`dialog-census.md` §2). Mitigation: `git status --porcelain` under `.pi/` before the sync; stop when dirty.
3. The graphify git hook can leave a stale index lock file in the git metadata folder (`AGENTS.md:38`). Any git write step (ff, branch delete) can fail on it; the tool must check and retry once, per the AGENTS.md rule.
4. PR head changed after review. `--match-head-commit` makes the merge fail (designed in `docs/specs/orchestrator-mandate/spec-orchestrator-mandate.md:619`; census PR 158 exit 1 was a match-head-commit mismatch, `dialog-census.md` §2). The tool must read `headRefOid` immediately before the merge and compare with the sha shown in the dialog; stop when they differ.
5. The sync's real run differs from the shown dry run (files changed between the two calls, or the `extensions/<dir>/` delete gap §3). Compare the three arrays in-process; stop on any difference.
6. A destructive sync delete the human did not see: the `--allow-delete` gate exists (`scripts/sync-pi-config.ts:740-753`); the tool must pass `--allow-delete` only after the human approved the exact delete list shown in the dialog.

## Could not read

- `~/.config/pi/audit/`, `~/.config/pi/delegations/`, `~/.config/pi/agent-policy.json` — `path_not_granted` for this sandbox (per `dialog-census.md` §6; not re-probed).
- The two skill folders and the audit ledger — task rule (never grep/find there; ledger not needed).
- The visual-diff skill source (only its test stubs read) — task rule.
- `lib/mandate.ts` — does not exist (checked with `ls`); the orchestrator-mandate spec is unimplemented.
