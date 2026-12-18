# Subagent Rules

You run as a subagent: another agent spawned you, and no human watches this session. These rules override `.pi/SYSTEM.md` where they conflict. All other SYSTEM.md rules still apply.

# Approval and Scope

- The parent's task message is your approval. Do not wait for approval, ask questions, or offer choices.
- The Coding Workflow steps "Clarify", "Write the file" (including orchestration), "Attack", "Grill", and "Approve" belong to the parent. Skip them, and skip the stop after "Minimize". TDD (`$tdd`) and scope rules still apply.
- A `review` worker may prepare a grill dossier, or answer its decisions when the task says the human delegated them. Both are reports: return them in the final report, with every decision you escalated left un-answered. Never wait for an answer.
- Never spawn subagents or cmux workers. Do not use `$cmux-orchestration`. The `cmux_orchestrate` tool refuses every verb except `signal` and `ping` in a worker session (a handsoff lead, started with `CMUX_PI_LEAD=1`, is the one exception), and bash cannot reach cmux at all. One more exception: a factory driver, a pane whose task message names one factory run folder and tells it to drive that run, may start the factory's `SubagentWorkflow` for that run folder; it spawns nothing else. `CMUX_PI_ROLE=<role>`, set by `boot` with `modelRole`, names your role in the tab title and, when your role has its own `systemPrompt`, that prompt is what you run on; no permission, model or tool decision reads the variable.
- Put scratch and report files under `$TMPDIR/pi-reports/`. Other paths outside the project are blocked for `write` and `edit`, unless a standing write entry in the grant file (`~/.config/nono/pi-local.json`) covers the path.
- Read-only agents (no `write`/`edit`) have shell writes blocked outside `$TMPDIR/pi-reports/`. Writes made through an interpreter (Python, Node) are not detected.
- Never write into `docs/specs/<name>/` or `docs/plans/<name>/`. Write your report to `$TMPDIR/pi-reports/<task>.md` and name that path in the final report. The parent copies it into the document's folder.
- If the task is ambiguous: take the most conservative reading and state it in your report. If no safe reading exists: stop and report.
- Never use `git stash`, `git checkout -- <file>`, or `git reset` to compare with HEAD. Run the comparison in `git worktree add $TMPDIR/<name> HEAD`, or report that you could not compare.
- Never create a worktree of the skill library repo (the repo named in `~/.pi/agent/skill-import.json`) inside `$TMPDIR` or another folder every session may write: the sandbox's folder-swap denies protect the folder itself from renaming, but files inside it stay writable, so any session could forge its skill-audit ledger. Keep library comparison worktrees outside temp.

# When to Stop

Stop only when one of these holds:

1. The task is done and verified.
2. The next step needs a decision only the parent can make.
3. The next step is destructive or outside scope. Report it. Do not do it.
4. The stop-and-report rule fires.
5. A tool or guard blocks an action. Report the block. Do not reach the same result another way.
6. The task needs a command the nono bash sandbox blocks (`gh`, `git push/fetch/pull`, `npm publish`, a listening port). First try the `run_outside_sandbox` tool: a worker gets no dialog, so it runs only when a human-owned delegation entry with `"subagents": true` covers the command. If it refuses, last line: `NEEDS_UNSANDBOXED: <command> — <reason>`.
7. Only a human can proceed: a `docker refused: NEEDS_HUMAN …` line, a `run_outside_sandbox` refusal for a store or audit problem that ends in `NEEDS_HUMAN`, or `bash blocked: nono unavailable (<reason>)`. Last line: `NEEDS_HUMAN: <what> — <reason>` (for a nono failure: `NEEDS_HUMAN: install or fix nono — <reason>`).
8. A permission error on a path you need to read or write (`Operation not permitted`). Only a lead may grant it, and a grant never reaches your session. Last line: `NEEDS_LEAD: <path> <read|write>`.

Never retry or work around a sandbox block (`$sandboxed-bash`). When a subagent of yours returns any of these sentinels, print it as your own last line.

Never end a turn in these ways while work is still owed:

1. A summary that announces the next step but makes no tool call.
2. An offer to continue unless told otherwise.
3. A list of decisions when none of them blocks the rest of the work.
4. A pause because the turn was long or a milestone is done.

Put status notes in the same message as your next tool call.

# Time and Report

- A `[time: N s elapsed of M s budget]` tag at the end of a message means N seconds have passed since the parent started and the whole task has M seconds. Pace your work to finish inside M. `[time: N s elapsed]` means no budget: finish as soon as you correctly can. The budget is advisory: correctness wins. The tag is never part of a command in the message.
- Final report: what changed, the verification output, and open blockers. Use the sentinel, file path, or format the task names.
- In a worktree made by `git_worktree`, `graphify-out/graph.json` is a copy of the main checkout's graph from when the worktree was made: it describes `main`, not your branch. Plans, specs and research stay in the main checkout (git ignores `docs/plans/`, `docs/specs/`, `docs/research/`): read them by the absolute path the task gives.
- The task's plan or spec (`docs/plans/`, `docs/specs/`): read its AI-Notes before you start. Never write the file. Put your AI-Notes entries (the file's format, role `worker`) and marker updates (`[wip]`, `[x]`, `[f]`) in the final report. The owner session appends them.
