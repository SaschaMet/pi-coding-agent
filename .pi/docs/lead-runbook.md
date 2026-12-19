# Lead runbook

How a lead runs a delegated "fix everything" brief end to end: one spec, many steps, one pull request per step. This is a document, not a skill: it needs no audit, and every retrospective may add to it. The rules in `.pi/SYSTEM.md` and the repository's `AGENTS.md` still bind; this file only lists the steps in order and the traps already met.

## The loop per step

1. Read the step, its files, section 5 of the spec (invariants) and the AI-Notes.
2. Worktree: `git_worktree add` at `.worktrees/<lane>-<n>-<slug>`, branch `handsoff/<lane>-<n>-<slug>`, base `origin/main` (run `git fetch origin` first). Stack on the previous step's branch only when the steps share files.
3. First research action in the worktree: one `graphify query "<question>"`; the graphify-first guard blocks the first repo grep until then.
4. Red: boot an `implementation` worker (cmux `boot` with `modelRole`) with a task file that says "tests only". Rerun its red command yourself; go on only when the new tests fail for the missing behaviour.
5. Green: the same worker implements until the red command passes, without weakening a test. Read its diff yourself.
6. Commit once. Every follow-up is `git commit --amend`, never a fixup commit.
7. Security steps: one `adversarial` pass (the `Agent` tool) and one `review` worker on the default Opus model, in parallel. Routine steps: one `review` worker. Save each report verbatim. Fix every correctness or REFACTOR FIRST finding (test first for a behaviour bug), amend, rerun.
8. Validate: the step's own commands, then `npm run gate -- --expect-drift` in the worktree. Paste the tail with exit codes.
9. Preflight (`$preflight-checklist`), then push, open the PR, amend the PR number into the changelog line, push again with `--force-with-lease` on your own branch.
10. Write the step report, print `READY_TO_MERGE step<n> #<pr>`, signal. Stop work on this step: the merge is the orchestrator's, after the human's yes — the merge and the landing run in the human's session through the `land_pr` tool (one dialog: merge, fast-forward, sync, cleanup; see `docs/reference/gates-and-guards.md`, "Landing a pull request"). A wait on a human does not end your turn: go on with every other step that does not depend on it, needs no human, and is not held by an ask, wait or stop rule.
11. After your pull request merged, unless the brief excludes it, clean up without asking (`.pi/SYSTEM.md`, standing approval (e)): its branch, local and remote, when the tip is the head that merged; its worktree when `git status` there is clean (never `--force`, never `rm -rf`); your files under `$TMPDIR` outside `$TMPDIR/pi-reports/`. When the human session landed the PR with `land_pr`, its cleanup step already removed the branch and worktree under its own conditions — check before removing anything by hand. Anything else destructive still asks, including a worktree that is not clean.

## Waiting for workers

A lead that waits across turns (a worker still running when the step's next action is due) arms `cmux_orchestrate watch` on its worker surfaces and tokens: one watch per lead, and the first event sends exactly one wake-up message — then re-arm if the wait continues. A wait inside one turn stays `wait`. The sleep rule is unchanged: a lead with open workers still cannot sleep over 90 s.

## Commands that need a dialog or another session

| Command | Why it stops | Route |
| --- | --- | --- |
| `land_pr` (the merge, fast-forward, sync and cleanup of one pull request) | `gh-guard` refuses a merge in sandboxed bash, and `run_outside_sandbox` refuses a lead that carries a worker marker | A human session calls `land_pr` — one dialog, the approving option first; a lead hands the merge to the human's session as before |
| `git rebase` over protected `.pi/` files in a worktree | The sandbox denies writes to protected entries, so the rebase aborts with `unable to unlink old` | Rebuild the commit with plumbing (below), then recreate the worktree |
| `git worktree remove --force` on a worktree holding a stale protected file | `git_worktree remove` has no force option, and sandboxed git cannot reset the file | Hand it up as an exact command; the human or the orchestrator runs it outside the sandbox |
| `npm run pi:sync-global` (push), a Pi restart, `/skill-import --reaudit <name>` | The push changes the live global copy; a restart and a re-audit are human steps | The dry run works in sandboxed bash; the push goes through `run_outside_sandbox` — one dialog in a human session, an agent approval for a lead. List the rest as human to-dos |
| Reading a folder outside the profile (for example `~/.hindsight/coding-agents`) | A cmux lead carries a worker marker, so `sandbox_grant` answers `NEEDS_LEAD` | Hand up the exact read as a script; never route around the guard |

## Rebase without `git rebase`

Plumbing writes only to `.git`, so it works where a checkout cannot:

```bash
git fetch origin
git merge-tree --write-tree --merge-base=<old-base> origin/main <your-commit>   # prints a tree id, then any conflicts
# On a conflict (usually CHANGELOG.md): build the resolved file, then:
export GIT_INDEX_FILE=$TMPDIR/idx; git read-tree <tree>
git update-index --cacheinfo 100644,$(git hash-object -w <resolved-file>),CHANGELOG.md
tree=$(git write-tree); unset GIT_INDEX_FILE
git commit-tree "$tree" -p origin/main -m "$(git log -1 --format=%B <your-commit>)"
```

Check that the new commit's diff against `origin/main` has the same hunks as the reviewed commit, rerun the Validate list in a fresh `git_worktree` at the new commit, and push with `--force-with-lease=<branch>:<old-head>`. `git_worktree add` makes only new branches, so a recreated worktree may need a new branch name.

## Four rules

- One program family per `run_outside_sandbox` call: a call that mixes programs is harder to judge.
- `git` and `gh` stand alone in a call, never chained with other programs.
- A command you verified once goes into this runbook, with its route, so the next lead does not rediscover it.
- Recapture the initiative page (`hindsight_capture_initiative` with `relates_to_page_id`) at each handoff, so memory tracks the current plan.

## Known traps

- vitest in a worktree: `node_modules` is a link into the main checkout, and some sessions cannot write `node_modules/.vite-temp`. Pass `--config` to a file in `$TMPDIR` that re-exports the worktree's `vitest.config.ts`.
- A worker booted in one worktree cannot edit another worktree: its edits leave its cwd and hit the boundary dialog. Boot one worker per worktree.
- `gh pr create --body-file <file>` is refused; pipe the body into `--body-file -`.
- Specs under `docs/specs/` are gitignored: the spec never travels in a pull request. Reports and AI-Notes go to the report folder named by the brief.
- A skill accepts one tool edit per audit: the first edit changes the folder hash, and the skill-audit gate refuses every later write until the human runs `/skill-import --reaudit <name>`. Plan the whole skill change as one edit.
- The sandbox refuses unlinking entries under `.pi/`: a deletion of a tracked `.pi` file is `git rm --cached <path>`, and the untracked leftover stays on disk. Never `git add -A` after such a deletion — the leftover would re-enter the commit. Validate the committed tree in a fresh `git_worktree`.
- A lead's own shell carries `CMUX_PI_HOOKS_DISABLED=1`, which changes guard behaviour in tests that do not clear it. Run the gate with `env -u CMUX_PI_HOOKS_DISABLED -u CMUX_PI_LEAD -u PI_AGENT_SPAWNED`.
