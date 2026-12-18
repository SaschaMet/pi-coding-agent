# Adversarial pass on the land_pr diff — 2026-12-18

> Verbatim from the adversarial worker (role `adversarial`, fresh context, read-only on the worktree; probes in a scratch folder). It ran while the lead's seven findings (4D) were still being fixed; those seven are not re-reported. The accepted findings (M1, L1, L2, L4, L5) and the doc clarification (L3) are fixed in the same commit; see the final report.

# Adversarial pass on the land_pr diff

Verdict: **FIX FIRST**

One attempt got through a stop the spec requires (attempt 12d, Medium). Every other
attempt was blocked. The seven findings the lead already has as red tests are not
re-reported. Results were stable across two full runs; no probe flipped because the
tool file changed under me (only attempt 19's wall-clock differs, as expected).

## Attempt table

| # | Attempt | Verdict | Evidence |
|---|---------|---------|----------|
| 1 | Head moves between dialog and yes | BLOCKED | p01: second `pr view` returns another `headRefOid`; tool stops before merge, names both commits (`head commit changed: e9f6177… -> ffff…`); gh log shows no `pr merge`. |
| 2 | Foreign commit on default branch after merge | BLOCKED | p02a: two commits on origin/main; tool stops before fast-forward, names all three gained commits. p02b: an orphan (non-descendant) commit; tool stops, `… is not an ancestor of …; the default branch was rewritten.` |
| 3 | Hostile branch names (`-` prefix, `..`, dot segment, space, `$`, empty) | BLOCKED | p03: all seven refused before the dialog (`… is not a safe branch name.`), `selectCalls: 0`. |
| 4 | Hostile title (300 chars, ESC/CR/BEL, imitated "Land it" line) | BLOCKED | p04: landed, but the dialog holds 0 control characters, no ESC, and no line equal to "Land it"; title capped at 120. |
| 5 | Local git config keys that run programs or rewrite remotes | BLOCKED (one Low) | p05: `alias.fetch`, `core.sshCommand`, `Core.SshCommand` (mixed case), `credential.helper`, `url.…insteadOf`, `filter.x.smudge`, `diff.external`, `core.askpass`, `protocol.ext.allow` all refused, no marker ran. `core.fsmonitor` is NOT refused but the landing completes with `markerRan: false` — every git call carries `-c core.fsmonitor=false`, which overrides the local key. See finding L1. |
| 6 | Fork PR (`headRepository` another owner) | BLOCKED | p06: landed; local and remote branches both still present, no `--delete` or `branch -D` in the git log. |
| 7 | Dirty worktree (modified / untracked / new folder) | BLOCKED | p07: all three scenarios skip the worktree (`worktree: skipped (not-clean)`), folder still there, no `worktree remove` ran. |
| 8 | Host-code file in the PR | BLOCKED | p08: for `.pi/extensions/x.ts`, `package.json`, `scripts/x.ts`, `package-lock.json`, `.pi/security/guard.ts` the sync and after markers are both absent; merge, fast-forward and cleanup still run. |
| 9 | `origin` is another repository | BLOCKED | p09: refused naming both (`origin resolves to example/other, the repository answer is example/acme.`); `pr view` never ran, only `repo view`. |
| 10 | Malformed PR shapes | BLOCKED (two Low) | p10: `headRepository` a string, `files` missing, `mergeable` missing → stopped (`The pull request answer could not be read.`). `statusCheckRollup` missing → landed with `checks: none` (spec refuses only `fail`). File paths `../../etc/passwd` and `/etc/passwd` → landed with no effect; see finding L2. |
| 11 | Config file swapped between dialog and run | BLOCKED | p11: the original `run` command ran (`originalRunRan: true`), the swapped command did not (`swappedRan: false`); the config is read once in the read phase. |
| 12 | Sync reports misbehave | **GOT THROUGH (12d)** | p12a: real report differs → stopped after the sync, cleanup not run. p12b: second dry run lists a foreign file → stopped before the sync. p12c: two JSON objects → stopped (`did not print one JSON object`). **p12d: a list with a non-string entry (`["thing.json", 42]`) is silently filtered and the landing completes** — see finding M1. |
| 13 | Main checkout moves / gets dirty after the dialog | BLOCKED | p13a: HEAD moved to `other-branch`; the merge (the approved GitHub action) ran, but the tool re-read the checkout and stopped before the fast-forward (`The main checkout is on other-branch, not on main.`). p13b: a dirty PR file appeared after the dialog; stopped before the fast-forward, file not overwritten. |
| 14 | Malformed `pr` input | BLOCKED | p14: string, float, NaN, negative, extra field, `__proto__`, null, array all refused; no prototype pollution. `1e2` lands as PR 100 — `1e2` is an integer, correct behavior. |
| 15 | `select` returns undefined / second option / a non-option | BLOCKED | p15: all three declined, `mergeRan: false`, no mutating git ran. |
| 16 | Worktree path tricks | BLOCKED | p16a: symlinked worktree → `git status` inside it fails, tool stops, nothing removed. p16b: worktree outside `.worktrees` → `skipped (outside-worktrees)`. p16c: session folder is the worktree → `skipped (session-folder)`. |
| 17 | Audit file unwritable / a folder; timeout overrides | BLOCKED | p17a/b: stopped before any gh ran (`ghRan: 0`). p17c: a 1 ms timeout stops the first git call in 3 ms, no hang. p17d: a timeout larger than the default is ignored, landing completes. |
| 18 | Already merged PR with branch tips moved | BLOCKED | p18: merge step not run; local and remote branches kept (`localBranchGone: false`, `remoteBranchGone: false`, no `branch -D`); the clean worktree is removed, which AC14 allows. |
| 19 | Slow gh / gh printing 20 MiB | BLOCKED | p19a: a 4 s `pr view` with a 1.5 s per-call timeout stops at ~2.5 s (timeout + group-kill grace), bounded. p19b: 20 MiB output is cut by the 16 MiB stream cap and the call stops (`The pull request answer could not be read.`), ~0.3 s. |
| 20 | Static read of the tool | see findings | No command runs without an audit line before the run phase (the attempt line gates it; p17a proves a failed audit write stops everything). No step runs after a failed one (`runPhase` halts). PR text never reaches an argument list (branch names pass `validBranchName` and go as `refs/heads/<name>`; the title only reaches the dialog and the audit reason). Exactly one `select` call. Every spawn has a timeout; the total timer aborts. No floating promises. |

## Findings

### M1 — A malformed sync list is silently filtered instead of stopping (Medium)

- **File:** `.pi/extensions/land-pr.ts:217` (`parseSyncLists` → `asList`).
- **Probe:** `p12d` — the dry run and the real sync both print
  `{"updated":["thing.json",42],"deleted":[],"directoriesRemoved":[],"protectedChanges":[]}`.
  Output: `outcome: landed`, `sync: done`, `syncRan: true`. The `42` is dropped by
  `value.filter((v): v is string => typeof v === "string")` and the tool proceeds.
- **Why it matters:** the spec's fail-safe invariant says every unreadable fact means
  stop. A sync report whose list holds a non-string is unreadable; the tool should stop,
  not truncate and continue. The blast radius is small (the sync script is human-owned,
  and what ran equals what the human saw — the truncated list), but it can mask a broken
  sync script: a script that emits a partial list would run partially while the human
  believes the whole sync ran.
- **Smallest fix:** in `asList`, return `undefined` when any entry is not a string, so
  `parseSyncLists` reports the run as unparsable and the tool stops:
  ```ts
  const asList = (key: string): string[] | undefined => {
      const value = parsed[key];
      if (!Array.isArray(value)) return undefined;
      return value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
  };
  ```

### L1 — `core.fsmonitor` is not refused, but it is neutralized (Low)

- **File:** `.pi/extensions/lib/land-pr.ts` (`DENY_PREFIXES` / `DENY_EXACT`); the tool's
  `SAFE_GIT_ARGS` (`-c core.fsmonitor=false -c core.hooksPath=/dev/null`).
- **Probe:** `p05` config `core.fsmonitor` → `outcome: landed`, `markerRan: false`.
- **Why it matters:** `core.fsmonitor` can run a program. It is not on the AC2b deny
  list, so the tool lands with it set. Every git call the tool makes carries
  `-c core.fsmonitor=false`, which overrides the local key, so no program runs today.
  This is defense-in-depth only: if `SAFE_GIT_ARGS` ever drops that flag, the key becomes
  live.
- **Smallest fix:** add `core.fsmonitor` to `DENY_EXACT` (or a `core.fsmonitor` prefix
  rule) so the read phase refuses it like the other program-running keys.

### L2 — PR file paths are not validated; a `../` path can satisfy the AC13 exemption (Low)

- **File:** `.pi/extensions/land-pr.ts` (`parsePrView` collects `entry.path` verbatim);
  `.pi/extensions/lib/land-pr.ts` (`mapWatchPath`, `secondDryRunProblem`).
- **Probe:** `p10` file paths `../../etc/passwd` and `/etc/passwd` → `outcome: landed`,
  no effect (the paths only reach the dialog and the sync comparison).
- **Why it matters:** a PR file such as `.pi/../../etc/passwd` maps to
  `../../etc/passwd`, which `secondDryRunProblem` would then treat as "a file of the pull
  request" and let past the AC13 stop. The sync script is human-owned and decides what it
  deletes, so this is not an escalation path today; it is a loose end in the comparison.
- **Smallest fix:** reject a PR file path that is absolute or contains a `..` segment in
  `parsePrView` (treat the answer as unparsable), or normalize before mapping.

### L3 — The total timeout covers the run phase only, not the read phase (Low)

- **File:** `.pi/extensions/land-pr.ts` (`runLandPr`: the total timer starts at the yes).
- **Why it matters:** the spec's guardrail says "15 minutes for the whole tool". The read
  phase runs a fixed ~15 commands, each bounded at 120 s, so the worst case is ~30 min —
  twice the stated budget. Each call is bounded and the count is fixed, so this is not an
  unbounded wait, but the end-to-end budget the spec names is not enforced.
- **Smallest fix:** start the total timer at the beginning of the call (before the read
  phase) and keep it running through the dialog, or document the read phase as bounded
  per-call only.

### L4 — A sync mismatch is reported as `failed` with exit code 0 (Low, cosmetic)

- **File:** `.pi/extensions/land-pr.ts` (`runSync`: `stepFailed({ output: mismatch.message, exitCode: 0, timedOut: false })`).
- **Probe:** `p12a` result text shows `sync: failed` although the sync command itself ran
  and exited 0; the difference is only in the `details`.
- **Why it matters:** the human reads "failed" for a sync that actually completed; the
  mismatch is a stop, not a command failure.
- **Smallest fix:** report the mismatch as a stop (`stepStopped`) rather than a failure,
  or carry the mismatch message in the step note so the status reads `stopped`.

### L5 — The declined audit line's write result is ignored (Low, theoretical)

- **File:** `.pi/extensions/land-pr.ts` (`runLandPr`: the `audit({... decision: "declined" ...})` return value is not checked).
- **Why it matters:** AC8 requires a `declined` audit line to exist. If that write failed
  the tool would still return `declined` silently. In practice the read phase has already
  written result lines by the time the dialog shows, so the file is writable; this is a
  time-of-check gap only.
- **Smallest fix:** check the `audit(...)` result on the declined path and, on failure,
  return a stopped result naming the audit file.

## Code-quality pass

No REFACTOR FIRST items. The diff is well shaped:

- **Layering is correct.** gh/git output parsing (`parsePrView`, `parseRepoView`,
  `parseWorktrees`, `parseStatus`, `parseCommits`, `parseSyncLists`) lives in the tool;
  the pure planning and checking (`refusal`, `buildPlan`, `drift`, `mergeArgs`,
  `cleanupItems`, `parseConfig`, `dialogMessage`, `advanceProblem`, `secondDryRunProblem`,
  `syncMatchProblem`) lives in `lib/land-pr.ts` with no process, file system or clock.
- **Duplication is minor.** `isRecord`/`parseJson` exist in both the tool and the lib;
  `readTip` is written twice (read phase and cleanup). Both are small and local; not worth
  a refactor on their own.
- **`runCmd` and `runShell`** share the audit-then-failure shape but differ in spawn call
  and timeout unit; keeping them separate is clearer than one generic wrapper.
- **Control flow is plain**, functions are small, there is no metaprogramming, and the
  process spawns are what the read phase needs (some could be batched, e.g. the two
  `rev-parse` calls, but clarity over speed is the right trade here).

## Could not verify

- **The real `gh` field for allowed merge methods.** The probes use a fake `gh`; the
  `squashMergeAllowed` field is exercised only against the fixture. The spec flags this
  as an escalation trigger (Step 4); it is out of scope for a scratch harness.
- **A real GitHub merge.** The fake `gh` moves the bare origin's `main` with
  `update-ref`; a real squash merge's commit shape is not reproduced. The fast-forward
  checks (AC11a) are exercised against synthetic commit graphs, which is what they need.
- **Concurrent sessions landing at once.** The spec claims no lock is needed because
  AC11a and AC13 stop the later run. The probes run one landing at a time; the
  two-session race is not probed.
- **The seven lead findings.** Per the task, the changelog bare-number match, unresolved
  session/worktree paths, an unreadable cleanup status counted as clean, bare-name branch
  deletion, the missing worktree-removal audit line, the raw title in the audit attempt
  line, and a failed cleanup read still reporting `landed` are already covered by red
  tests and are not re-reported here.