# Grilling Dossier: land_pr — one approval lands a pull request

> Date: 2026-12-18
> Mode: un-answered dossier, prepared by the review worker · Grill Status row 1
> Scope: `docs/specs/land-pr/spec-land-pr.md` (377 lines), the attack report `adversarial-2026-12-18.md`, both research notes, verified against the extensions and scripts the spec names.

## Opening Brief

- **What this plan does:** adds one tool, `land_pr`, that asks one dialog per pull request and then merges it — squash, pinned head — fast-forwards the main checkout, syncs `.pi/` to `~/.pi/agent`, runs the configured after-commands and cleans up, stopping on any surprise.
- **Why it is being done:** 67 outside-sandbox dialogs, all approved, and 61 question cards in two days; one landing cost up to 8 dialogs.
- **What breaks if it is wrong:** a merge you did not see lands on main, or half-synced code runs on your host in every later session.
- **What I checked:** the four documents, `run-outside-sandbox.ts`, `session-kind.ts`, `git-worktree.ts`, `sandbox-bash.ts` plus its lib, `config-write-guard.ts`, `smoke.ts`, the extensions-index test, the sync script notes, and the pi SDK type for `ui.select`.
- **Triage counts:** 20 open points — 3 decisions (one option is a one-way door), 7 default changes, 1 simplification pending, 9 closed. No open Critical; all 19 accepted attack findings verified as landed.

## Attack Findings: Did They Land? — all 19 checked in the text

| Finding | Verdict | Where in the spec |
| --- | --- | --- |
| C1 sync runs merged repo code, dialog never showed it | landed | AC6 `:185` changed files in the dialog; AC6a `:186` host-code files first; the §5 one-limit contract `:264`; open Q8 `:350` |
| H1 branch-name rule weaker than the one it should reuse | landed | AC3 `:179` — no leading dash, no `..`, no dot-led segment, character class; AC14 `:199` passes refs as `refs/heads/<name>` |
| H2 origin never tied to the PR base repository | landed | AC2a `:174` |
| H3 no post-merge tip check before fast-forward | landed | AC11a `:196` — P0 recorded, P0..T must be exactly one commit |
| H4 safe git args do not cover local config | landed | AC2b `:175` deny-listed keys; Step 4 `:241` — git runs only after AC2b passed |
| H5 promised argv runner and binary-trust rule missing | landed | Step 1 `:216` `runArgv`, same process-group kill, caps, scrub; Step 4 `:241` binaries resolved outside agent-writable folders |
| M1 PR title can forge dialog lines | landed | AC6b `:187` — control characters stripped, 120-char cap |
| M2 AC13 path mapping undefined, re-run dry unaudited | landed | AC13 `:198` — a PR file `<watch>/x` maps to sync path `x`; re-run audited like every step |
| M3 AC15 remaining steps undefined | landed | AC15 `:200` — per-step done predicates |
| M4 AC5 wording vague | landed | AC5 `:181` — three named checks |
| M5 fork PRs delete the wrong remote | landed | PrFacts `headRepository` `:90`; fork rule in AC14 `:199` |
| M6 `docs/Architecture.md` stale and missing | landed | Modify list `:137` |
| L1 failing required checks pass AC3 | landed | `checks` field `:90`; refusal on fail in AC3 `:179` |
| L2 auto-delete repos, remote branch already gone | landed | AC14 `:199` — already gone counts as done |
| L3 after command reports a patch as needed | landed | AC18a `:208` — shows output, marks failed, never runs apply |
| L4 AC20 byte-identical pins wording | landed as intended | AC20 `:209` — existing sync tests are the contract, accepted in part per the AI-Note |
| L5 worktree path symlinked | landed | AC14 `:199` — real path before any check |
| L6 mutating vs read-phase commands undefined | landed | AC17 `:205` — read-phase command list named |

None is missing or only partly landed.

## Spec Claims Verified Against Code

- **The binary rule exists as claimed.** `findBinary` resolves a binary from PATH outside writable roots — `.pi/extensions/lib/sandbox-bash.ts:93` — used for git at `.pi/extensions/sandbox-bash.ts:549`. Git runs with a two-setting safe-args constant that turns off fsmonitor and hooks — `.pi/extensions/lib/git-worktree.ts:10` — plus `GIT_CONFIG_NOSYSTEM=1` and no `GIT_DIR`-style variables — `git-worktree.ts:468-475`. Those settings cover hooks and fsmonitor only, so AC2b is the real guard against local config, exactly as H4 said. Guard note: the bash content guard refused one heredoc segment that quoted the hooks setting literally, reading it as a config change; this dossier describes the constant in words and does not retry the literal.
- **What `isHumanSession` needs.** An interactive UI; no `WB_WORKER`; no `CMUX_PI_HOOKS_DISABLED`; no agent-spawned marker; an `Agent` tool owned by the pi-subagents extension; a readable system prompt without the subagent tag; mode `tui` — `.pi/extensions/lib/session-kind.ts:45-58`. Every unreadable fact means agent — `session-kind.ts:1-2`.
- **What `scrubEnv` removes.** `SANDBOX_RUNTIME`, `SANDBOX_GRANTS`, and any name matching the secret-looking patterns `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PASSWD*`, `*API_KEY*`, `*_KEY`, `*CREDENTIAL*`, `*AUTH*`, case-insensitive; it adds the agent-spawned marker — `.pi/extensions/run-outside-sandbox.ts:54,168-180`.
- **Can gh still authenticate afterwards — yes, proven by use.** `GH_TOKEN` and `GITHUB_TOKEN` match the token pattern and are stripped, yet `gh pr merge` ran through this exact helper 6 times on Dec 17–18 plus `gh pr ready 8 && gh pr merge 8` in the factory repo, all approved with exit codes recorded in the census §1–2. gh authenticates via the keychain or its hosts file, not via env. The AI-Note probe can stay as a Step 4 sanity check; it is not an open risk, and `runArgv` reuses the same scrub, so the same environment applies.
- **Can `ctx.ui.select` show a long message?** The SDK type is `select(title: string, options: string[], opts?)` with no length cap — `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:85`. Existing dialogs are a few hundred characters — `run-outside-sandbox.ts:563-568`, `config-write-guard.ts:216-219`. Whether the TUI renders a multi-kilobyte title well is unverified; default change 6 adds a manual check.
- **Is an extension under `.pi/extensions/` discovered automatically — yes.** Smoke walks the folder, imports every `.ts` file and registers its tools — `scripts/smoke.ts:124-133`; `REQUIRED_EXTENSIONS` `:14-18` pins only three must-exist files; no settings list names extensions. The hard requirements are the bullet in `.pi/extensions/AGENTS.md` — `test/extensions-index.test.ts:17-24` — and the tool table in `docs/reference/commands.md`; Step 5 covers both. But the extension-copy drift guard fails the gate while the new file is unsynced — `scripts/smoke.ts:232-249` — see default change 4.

## Triage

> One row per open point. Route is a decision, a default change, a simplification, or closed with the line or evidence that closed it.

| # | Tier | Door | Finding | Route |
| --- | --- | --- | --- | --- |
| T1 | High | reversible | One yes covers merged repo code that then runs on the host — spec Q8, carried from C1 | Q1 |
| T2 | High | one-way door on option B | Which sessions may call the tool — the factory orchestrator, lead panes, any agent route | Q2 |
| T3 | Medium | reversible | Cross-repo landing and the `cwd` input — spec Q6; also the subtractive pass | Q3 |
| T4 | Medium | reversible | Spec Q1, where repo-specific commands come from | closed — a repo-owned key is clone-controlled, `docs/reference/configuration.md:239`, and breaks the §5 contract `:266`; amendment 1 |
| T5 | Medium | reversible | Spec Q2, uncommitted files the sync would copy | closed — the checkout holds such files on ordinary days (census, PR #157 uncommitted ledger; MV4 `:299`); AC7 `:188` plus AC13 `:198` carry the safety; amendment 2 |
| T6 | Medium | reversible | Spec Q3, draft PRs | closed — the owner already approves ready+merge as one action, census F#8; but the recommended ready step never became an AC; amendment 3 adds it |
| T7 | Medium | reversible | Spec Q4, missing changelog line | closed — writing it would change the pinned head or add a second commit on main; AC4 `:180`; amendment 4 |
| T8 | Medium | reversible | Spec Q5, cleanup in the same yes | closed — the one-dialog choice is the owner own, TLDR `:13`; AC14 `:199` never forces; amendment 5 |
| T9 | Medium | reversible | Spec Q7, dialog replaces the merge card | closed — census shows the card and the following dialogs approving the same substance twice; Step 5 `:251` carries the evidence-message requirement; amendment 6 |
| T10 | Medium | reversible | Carried: is the AC2b key list complete | closed — every config family that makes the used git commands run a program is listed (alias, ssh command, askpass, gitproxy, credential, url rewrite, filter, diff external, protocol); hooks and fsmonitor are neutralized by the safe args, `git-worktree.ts:10`; merge.tool needs a conflict, which a fast-forward never produces; local include lines surface in the config listing, so they cannot hide |
| T11 | Medium | reversible | Carried: does gh authenticate under the scrubbed env | closed — 7 successful gh runs through the same helper in the census; see the verification section |
| T12 | Medium | reversible | A session inside a worktree would read the wrong HEAD and fast-forward the wrong folder; the spec never defines the main checkout | D1, amendment 7 |
| T13 | Medium | reversible | A base repository that disallows squash merges fails only after the yes | D2, amendment 8 |
| T14 | Medium | reversible | gh missing or not logged in — read-phase failure handling is not an AC | D3, amendment 9 |
| T15 | Medium | reversible | Smoke extension-copy drift fails the gate while the new extension is unsynced | D4, amendment 10 |
| T16 | Low | reversible | The 15-minute total timeout can cut a sync in half; the state is not named | D5, amendment 11 |
| T17 | Medium | reversible | Two sessions calling the tool at once | closed — AC11a `:196` stops the later run before its fast-forward when the default branch holds more than the one merge commit, and AC13 `:198` stops it before the sync when the second dry run lists a foreign file; note added as amendment 12 |
| T18 | Medium | reversible | The squash commit message is built by GitHub from the PR | closed — the dialog shows the title, AC6 `:185`; the tree is pinned by match-head-commit, AC9 `:193`; the owner own manual merges pass no subject, census command list. Unverified: the GitHub default squash-message fields |
| T19 | Low | reversible | Tool description size in every session context | closed — spec §8 caps it under 600 characters and MV6 `:301` measures it; the largest existing description is about the same size, `run-outside-sandbox.ts:649-657` |
| T20 | Medium | reversible | Dialog rendering of a multi-kilobyte message | D6, amendment 13 |

## What We Decided, In Plain Words

- **The plan now does:** nothing changes yet — this dossier asks 3 questions and proposes 13 amendments. Six open questions of the spec (Q1–Q5, Q7) close by evidence, with the amendments below.
- **The biggest thing the amendments add:** the tool stops earlier and on more facts — a failed read phase, a repository that forbids squash merges, a session sitting in a worktree — all before the dialog, never after your yes.
- **What we chose not to do:** no lock for two sessions landing at once — the two drift checks already stop the second run; no squash subject flag — the title is shown and the head is pinned.
- **What is still open:** the 3 decisions below, un-answered.
- **Safe to implement:** no — the spec gate blocks while §10 has open items. Answer the 3 questions, then the sign-off applies the amendments.

## Questions Asked

**Round 1 of 1** — 3 questions, 0 of 3 asked so far.
Settled last round: nothing yet — this is the first round.
This round decides: what one yes may run on your host, which sessions may ask it, and which repositories it may land.

❓ **Q1** — **[High] one yes covers repo code that then runs on your machine**: The sync and the after-commands run the repository scripts as they are after the merge — and most pull requests here change exactly those scripts. Do you land such pull requests with the one dialog naming those files first, or does the tool refuse the sync step for them and you sync by hand?

   **The plan says now** — AC6a, spec `:186`, puts host-code files in the first block of the dialog; §5 `:264` states the contract plainly; §10 Q8 `:350` is still open between landing and refusing.

   **What this is** — After the merge, `land_pr` runs the configured sync command, which executes the sync script from the checkout — the version the pull request just changed — and then the package-patch check. Saying yes to the merge is saying yes to that code running on the host.

   **Why it matters** — This is the one place the tool runs code you approved as a diff, not as a command line. Accepting it means a pull request that quietly rewrites the sync script runs its rewrite under one yes — the dialog naming those files first is the whole defence. Refusing it means most pull requests here lose the sync step, because nearly all of them touch `.pi/extensions/` — the manual sync you would run instead is the dialog flood the tool exists to remove.

   **What you need to know** — Verified: the pre-merge dry run and the post-fast-forward dry run both use the same merged script, so AC13 cannot catch a changed script — the spec admits this in §5 `:264`. Also verified: the same acceptance already exists today — every merged extension runs in every later session, and your current landings approve sync commands whose script content you read as a diff, never as a command. Unverified: nothing.

   **A)** Land it; the dialog flags host-code files first — AC6a as written; Q8 closes as land. One yes per pull request, host-code files named in the first block. Costs: you accept that reviewed script changes run under the merge yes. Rules out a second approval for the majority of landings here.

   **B)** Refuse the sync step for such PRs — merge, fast-forward and cleanup still run; the result tells you to sync by hand. Costs: one manual sync for most pull requests in this repository. Rules out the silent acceptance, and with it most of the tool benefit.

   **C)** Ask me back / go deeper — you have a question, need more detail, or I have misread something. Nothing is decided; I answer first, then re-ask this one.

➡️ **Recommended: A** — B restores a per-landing manual sync in the very repository the tool was built for, and the risk B removes is one you already carry today with every merged extension. A is wrong if you want the sync never to run merged code without a second explicit approval — then pick B and accept the manual sync.

❓ **Q2** — **[High] which sessions may land a pull request**: The tool refuses every agent-started session. Your factory orchestrator and your lead panes run as panes an agent or a boot started. Which sessions should be allowed to call `land_pr`?

   **The plan says now** — AC1, spec `:172`: a session that is not human is refused, no dialog; Out of Scope `:59`: any route for agent sessions.

   **What this is** — The human proof is a checklist in code, `session-kind.ts:45-58`: an interactive screen, no worker marker, no cmux-worker marker, not started by an agent, an `Agent` tool owned by the pi-subagents extension, a readable prompt without the subagent tag, and the mode `tui`. Any unreadable fact counts as agent. A pane booted through cmux carries the cmux-worker marker and fails; a terminal session you started yourself passes.

   **Why it matters** — If the proof is too strict, the tool refuses the one session that lands the factory pull requests, and you fall back to single commands there. If you widen it, an agent pane could land pull requests through a delegation file — a standing route around the human yes that is expensive to withdraw once it exists.

   **What you need to know** — Verified: your factory session on Dec 18 showed live dialogs and you approved them, so it is not agent-started; the human proof would pass its environment checks. Verified: workers and lead panes made zero outside-sandbox calls in the two-day census — every landing ran from your own orchestrator sessions, so refusing panes changes nothing about today. Unverified: whether the factory session loads the pi-subagents extension, which the proof also requires — check once in that session before relying on it.

   **A)** Human sessions only, as the spec says — the factory orchestrator lands when you drive it as your own terminal session; panes and agents stay refused, exactly as today. Costs: the factory session must be a real TUI and load pi-subagents; check once. Rules out any agent landing route.

   **B)** Also allow named agent panes via your file — a human-owned delegation entry, like the ones `run_outside_sandbox` reads, would let one named lead pane land without a dialog. Costs: a standing agent route to the merge button; the spec Out of Scope forbids it today, and withdrawing it later means breaking files you wrote. Rules out the guarantee that a human saw every merge.

   **C)** Ask me back / go deeper — you have a question, need more detail, or I have misread something. Nothing is decided; I answer first, then re-ask this one.

➡️ **Recommended: A** — every landing in the census already ran from a human session, so B buys nothing observed and opens a route you would have to police. A is wrong only if you want the factory to land its own pull requests while you are away — then B, accepting that a file you wrote becomes the only guard.

❓ **Q3** — **[Medium] may one session land pull requests of another repository**: The spec lets you name any checkout under `~/Projects` as `cwd`, so one session can land pull requests of several repositories. No landing in the two-day census ever did that — each repository landed from its own session. Should the tool keep the wider reach, or land only the repository the session runs in?

   **The plan says now** — AC2 `:173` allows a `cwd` under the session folder or `~/Projects`; AC2a `:174` ties origin to the pull request base; §10 Q6 `:344` is open; MV5 `:300` assumes a second repository.

   **What this is** — `cwd` is an input field that says which checkout to work on. With it, a session in one repository can land a pull request in another, after proving the checkout belongs to that pull request. Without it, the tool works on the repository of the session, and finds the main checkout even when the session sits inside a worktree, per amendment 7.

   **Why it matters** — The wider reach means more path handling and every repository under `~/Projects` becomes landable from any session, still gated by one dialog naming the repository. The narrow form is less code and a smaller surface, and costs one session per repository — which is already your habit.

   **What you need to know** — Verified: all five landings on Dec 17–18 ran from a session inside the repository the pull request belonged to, including factory PR 8 from the factory session. The spec claim that the factory is the cross-repo case does not match the census. AC2a pins the origin either way, so both options are safe; this is a scope choice.

   **A)** Drop cwd; only this session's repository — the schema loses `cwd`; AC2, AC2a and MV5 shrink; a second repository needs a session there, as today. Rules out landing another repository without opening a session in it.

   **B)** Keep cwd; any checkout under ~/Projects — the spec as written; Q6 closes as allowed. Costs the extra path handling and the wider surface. Rules out nothing; adds reach no observed landing needed.

   **C)** Ask me back / go deeper — you have a question, need more detail, or I have misread something. Nothing is decided; I answer first, then re-ask this one.

➡️ **Recommended: A** — it is the smallest tool that covers every landing you actually made, and widening later is one field re-added; narrowing after habits form is harder. A is wrong if you soon want one session to land several repositories without opening sessions there — then B, which the origin check already keeps safe.

## Answers Given

| # | Question | Answer | Resulting Decision |
| --- | --- | --- | --- |
| 1 | Q1 host-code pull requests | B — refuse the sync step for such PRs (owner, cards, 2026-12-18; not the recommended option) | AC6a rewritten, AC6c added; spec Q8 closed |
| 2 | Q2 which sessions may land | A — human sessions only (owner, cards, 2026-12-18) | AC1 stands; no agent route |
| 3 | Q3 cross-repo landing and cwd | A — only the session's own repository (owner, cards, 2026-12-18) | `cwd` removed; spec Q6 closed |

## Amendments To Apply — after the sign-off

> Proposed now; applied only after the human signs off. Amendments 1–6 close spec questions Q1–Q5 and Q7 by evidence. Amendments 7–13 are the default changes. Q6 and Q8 stay open until Q3 and Q1 above are answered.

**Amendment 1 — spec Q1 settled: the human-owned config file.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q1
-- [ ] **Q1: Where do repository-specific commands (sync, patch check) come from?**
-      _Recommended:_ a human-owned file `~/.config/pi/land-pr.json`, keyed by checkout folder. A repository cannot hand itself host commands; this matches how delegation files work.
+- [x] **Q1: settled 2026-12-18 — a human-owned file `~/.config/pi/land-pr.json`, keyed by checkout folder.**
+      _Evidence:_ the alternative, a key in the repository `piSettings.json`, is clone-controlled (`docs/reference/configuration.md:239`) and would let a cloned repository hand itself host commands — against the §5 contract that repository files cannot add host commands, and against fail-closed.
```

**Amendment 2 — spec Q2 settled: list uncommitted sync files, never a stop.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q2
-- [ ] **Q2: Uncommitted files in the main checkout that the sync would also copy.**
-      _Recommended:_ listed separately in the dialog under their own heading; you decide by the one yes. Your checkout almost always holds such files (audit ledger, new skills), so a hard stop would make the tool unusable.
+- [x] **Q2: settled 2026-12-18 — listed separately in the dialog, never a stop.**
+      _Evidence:_ the census shows the checkout holds such files on ordinary days (PR #157 asked about its uncommitted audit ledger before landing); a stop would refuse most landings, and AC13 `:198` already stops the sync when the second dry run lists a file that is neither shown nor a PR file.
```

**Amendment 3 — spec Q3 settled, and the missing ready step becomes an AC.** Also one line in the §6.1 Changed Flows table: the After column gains `ready (drafts only)` before merge.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q3
-- [ ] **Q3: A draft PR.**
-      _Recommended:_ the tool runs `gh pr ready` as its first step under the same yes, and the dialog says "draft: will be marked ready". The factory opens drafts by design.
+- [x] **Q3: settled 2026-12-18 — the tool marks the draft ready as the first step under the same yes.**
+      _Evidence:_ the owner already approves ready+merge as one action (`gh pr ready 8 && gh pr merge 8`, factory PR 8, census §2).
```

```diff
@@ docs/specs/land-pr/spec-land-pr.md §3, after AC9
 - [ ] AC9: Given yes, When the merge runs, Then the recorded `gh` arguments are `pr merge <n> -R <owner/repo> --squash --match-head-commit <the sha shown>` and contain none of `--admin`, `--auto`, `--merge`, `--rebase`, `--delete-branch`.
+- [ ] AC9a: Given a draft PR and yes, When the run starts, Then `gh pr ready <n> -R <owner/repo>` runs as the first recorded step, before the merge, and the dialog named it as the first step. Verified in `test/land-pr-tool.test.ts`.
```

**Amendment 4 — spec Q4 settled: stop before the dialog.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q4
-- [ ] **Q4: Missing changelog line.**
-      _Recommended:_ stop before the dialog and name the command; the line belongs in the PR's one commit, so the tool cannot add it after review without changing the head.
+- [x] **Q4: settled 2026-12-18 — stop before the dialog and name the command.**
+      _Evidence:_ the tool writing the line would change the pinned head or add a second commit on main, both against the one-commit rule and the shown-is-run contract; AC4 `:180` already implements the stop.
```

**Amendment 5 — spec Q5 settled: cleanup under the same yes.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q5
-- [ ] **Q5: Is cleanup part of the same yes?**
-      _Recommended:_ yes, under AC14's three conditions (clean worktree, branch tips equal the merged head). Anything else is skipped and reported.
+- [x] **Q5: settled 2026-12-18 — cleanup runs under the same yes, under the AC14 conditions.**
+      _Evidence:_ the owner chose one dialog per pull request (TLDR `:13`); AC14 `:199` skips and reports any item whose condition fails and never forces.
```

**Amendment 6 — spec Q7 settled: the dialog is the approval, the agent posts evidence first.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §10 Q7
-- [ ] **Q7: Does the tool also replace the "merge?" question card?**
-      _Recommended:_ yes: agents call `land_pr` when a PR is verified and put the evidence (gate output, review verdict, open limits) in the message before the call; the dialog is the approval. `AGENTS.md` and the lead runbook require the evidence message.
+- [x] **Q7: settled 2026-12-18 — the dialog is the approval; the agent posts the evidence in chat first.**
+      _Evidence:_ the census shows the merge card and the following dialogs approving the same substance twice (PR #157: card at 17:09, then six step dialogs); Step 5 `:251` already writes the evidence-message requirement into `AGENTS.md` and the lead runbook.
```

**Amendment 7 — default change 1: the main checkout is derived, never guessed.** The spec says the main checkout in AC5, AC11 and AC14 but never says which folder it is; a session inside a worktree would read the wrong HEAD.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §3, after AC2b
 - [ ] AC2b: Given the checkout's local git configuration holds a key that makes git run a program or rewrite a remote (`alias.*`, `core.sshcommand`, `core.askpass`, `core.gitproxy`, `credential.*`, `url.*.insteadof`, `filter.*`, `diff.external`, `protocol.*`), When the read phase ends, Then the tool refuses and names the key. Pure check over the key list; verified in `test/land-pr.test.ts`.
+- [ ] AC2c: Given the session folder or `cwd` is a linked worktree, When the plan is built, Then every checkout fact (AC5, AC11, AC14) and the fast-forward target the main checkout — the folder that holds the git directory of the repository, resolved with `git rev-parse --path-format=absolute --git-common-dir`, the rule `lib/git-worktree.ts:476-484` uses — and the dialog names that folder in its first block. A main checkout that cannot be resolved is a refusal naming the attempt.
```

**Amendment 8 — default change 2: refuse before the dialog when the repository forbids squash merges.** Today the merge would fail only after your yes.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §3, AC3
-- [ ] AC3: Given PR facts where `state` is not `OPEN` and not `MERGED`, or `baseRefName` differs from `defaultBranch`, or `mergeable` is not `MERGEABLE`, or `checks` is `fail`, or the head branch is the default branch or a protected branch, or the head branch name starts with `-`, contains `..` or a segment starting with a dot, or has a character outside `[A-Za-z0-9._/-]`, When `refusal()` runs, Then it returns a reason naming the fact; with all facts good it returns undefined.
+- [ ] AC3: Given PR facts where `state` is not `OPEN` and not `MERGED`, or `baseRefName` differs from `defaultBranch`, or `mergeable` is not `MERGEABLE`, or `checks` is `fail`, or the repository disallows squash merges (read in the read phase via `gh repo view`; confirm the exact `--json` field against the installed `gh`), or the head branch is the default branch or a protected branch, or the head branch name starts with `-`, contains `..` or a segment starting with a dot, or has a character outside `[A-Za-z0-9._/-]`, When `refusal()` runs, Then it returns a reason naming the fact; with all facts good it returns undefined.
```

**Amendment 9 — default change 3: a failed read phase stops before the dialog.** Covers gh missing, gh not logged in, network down, a binary the trust rule cannot resolve.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §3, after AC16
 - [ ] AC16: Given any step exits non-zero or times out, When the tool returns, Then the result lists each step as `done`, `failed` or `not run`, and no later step ran.
+- [ ] AC16a: Given a read-phase command exits non-zero or times out, or a binary cannot be resolved outside agent-writable folders, When the read phase ends, Then the tool stops before the dialog, names the command, and no dialog is asked. Verified in `test/land-pr-tool.test.ts`.
```

**Amendment 10 — default change 4: the gate needs the drift flag until the first sync.** Smoke fails on extension-copy drift while `land-pr.ts` is not yet in the global copy — `scripts/smoke.ts:232-249`.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §4, Step 5 Validate
-  - [ ] `PI_TEST_SANDBOX=1 npm run gate` — 3/3 checks
+  - [ ] `PI_TEST_SANDBOX=1 npm run gate -- --expect-drift` — 3/3 checks, until the MV1 sync first copies the new extension
+        (smoke fails on extension-copy drift while `.pi/extensions/land-pr.ts` is not in the global copy; drop the flag after that sync)
```

**Amendment 11 — default change 5: name the half-synced state the total timeout can leave.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §8, risk table
 | Later step fails after the merge | Medium | per-step report, safe re-run (AC15, AC16) | No | finish by hand with today's commands |
+| The 15-minute total timeout cuts the sync mid-run | Low | a half-synced global folder is re-runnable: the sync recomputes its lists on every run (`scripts/sync-pi-config.ts:616-697`), AC15 shows the remainder, and no later step ran (AC16) | No | call `land_pr` again |
```

**Amendment 12 — default change 6: state why no lock is needed for two concurrent landings.** Prevents an implementer adding one.

```diff
@@ docs/specs/land-pr/spec-land-pr.md §5, contracts
 - One dialog per call. A stop never opens a second dialog; the human calls the tool again.
+- Two sessions landing at once need no lock: AC11a stops the later run before its fast-forward when the default branch gained more than the one merge commit, and AC13 stops it before the sync when the second dry run lists a file that was neither shown nor a PR file.
```

**Amendment 13 — default change 7: verify the long dialog renders.**

```diff
@@ docs/specs/land-pr/spec-land-pr.md §7, after MV7
 - [ ] MV7: After three landings, count dialogs in the audit file: one `land` attempt per PR.
+- [ ] MV8: Open the dialog on a pull request whose sync lists are the longest seen — 30 or more files — and check the whole message renders and scrolls. `ctx.ui.select` has no length cap (SDK type, `dist/core/extensions/types.d.ts:85`) and no dialog in this repo exceeds a few hundred characters today, so multi-kilobyte rendering is unverified.
```

## Default Changes

| # | Tier | Change | Why No Question Was Needed |
| --- | --- | --- | --- |
| 1 | Medium | Derive the main checkout from the git common dir; never run checkout facts in a linked worktree | A wrong folder is a correctness bug, not a preference; the derivation already exists in `git-worktree.ts:476-484` |
| 2 | Medium | Refuse before the dialog when the repository disallows squash merges | Fail closed, earlier; no preference involved |
| 3 | Medium | A failed read phase stops before the dialog and names the command | The §5 invariant already says every unreadable fact means stop; this names the missing case |
| 4 | Medium | Run the gate with the drift flag until the MV1 first sync | `scripts/smoke.ts:232-249` fails otherwise; a mechanical fix |
| 5 | Low | Name the half-synced timeout state and its recovery in the risk table | The state is real and the recovery already exists (AC15) |
| 6 | Medium | Add MV8: verify the long dialog renders | The one surface the tool exists for; unverified today |
| 7 | Medium | State in §5 why two concurrent landings need no lock | AC11a and AC13 close every interleaving; the note stops an implementer adding a lock |

## Simplifications

| # | Tier | Element To Delete Or Collapse | What It Was Serving | Reinstate When |
| --- | --- | --- | --- | --- |
| 1 | Medium | The `cwd` input and the cross-repo allowance — decision Q3 option A | Landing another repository from this session | You want one session to land several repositories without opening a session in each |

Considered and kept, with reasons: the AC4 changelog stop — the tool cannot know the preflight ran, and the stop lands before the dialog; the third sync command form for deletes — using it always would disarm the delete gate inside the sync script; the per-step audit lines — they are the record MV7 counts. The ready step (amendment 3) is kept because the factory opens drafts by design and the owner already approves it as one action.

## Net Effect On Plan Size

The amendments add about 14 lines of spec text — mostly failure handling before the dialog — and remove none. Decision Q3 option A would remove the `cwd` field and shrink AC2, AC2a and MV5. The session added no new mechanism beyond the spec own shape; the one subtractive pressure is decision Q3.

## Risks Accepted

| # | Risk | Tier | Reasoning |
| --- | --- | --- | --- |
| 1 | none yet — decision Q1 lands here once answered: the yes covering merged host code | High | un-answered |

## Open Issues

| # | Issue | Tier | Suggested Next Step |
| --- | --- | --- | --- |
| 1 | TUI rendering of a multi-kilobyte dialog title is unverified | Medium | MV8 on the longest real sync list |
| 2 | The exact `gh repo view` field for allowed merge methods is unverified | Medium | Confirm against the installed gh in Step 4; the Handoff escalation trigger already covers a missing field |
| 3 | Whether the factory session loads pi-subagents, which the human proof requires, is unverified | Medium | Check once in that session before relying on `land_pr` there |
| 4 | The GitHub default squash-message fields are unverified | Low | No spec change hangs on it; the title is shown and the head is pinned |

## Sign-off

- Signed off by the owner on 2026-12-18 (mode: I answer — cards). Amendments 1–13 applied to the spec, with the three answers above; Grill Status row 1 `done 2026-12-18`.

## Mode Recommendation

**I answer — browser** — the review tool on this dossier and the spec. Why: three decisions with evidence blocks, plus thirteen amendment previews the sign-off must show; the browser carries the whole dossier without pasting it into chat, and the sign-off question attaches to it. Cards work as a fallback: the three questions fit one dialog round, each card carrying the facts beside its options. Not delegated: decision Q2 option B is a one-way door — an agent route to the merge button is a standing security boundary, expensive to withdraw — and decision Q1 accepts a live host-code risk; the rule says a human mode while a one-way door or a Critical decision is open. A guarded delegation would escalate exactly those two and leave one question, which is not worth the round trip.
