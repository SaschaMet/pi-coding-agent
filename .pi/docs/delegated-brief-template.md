# Delegated brief template

A delegated brief is a task message that hands an agent the workflow's human turns. Under `.pi/SYSTEM.md`'s "Delegated brief mode", the brief counts as the approved plan, the grill is recorded `overridden <date>: delegated brief`, preflight and review still run, and every skipped step is reported with date and reason. The human writes the brief, or an agent writes it carrying the human's explicit override. Fill every section; write "none" where a section is empty. Quote error text verbatim — exact text in a code block, never a paraphrase.

A lead running a "fix everything" brief also reads `.pi/docs/lead-runbook.md`: the steps in order and the commands that need a dialog.

## Goal

<one sentence: the result the human wants>

## Context

<verified facts the agent cannot cheaply re-derive: paths with file:line evidence, environment facts, and exact error text quoted verbatim in a code block, never a paraphrase. Mark anything unproven `unverified: <why>`.>

## Tasks

1. <one action per task, in order, each with its expected result>

## Constraints

- <must / never / always rules: scope boundaries, forbidden paths, output folder, language, budget>
- End-of-session cleanup: <included — default: after a pull request the agent opened merges, it removes that pull request's branch (local and remote, when the tip is the head that merged), its worktree (when clean, never `--force`, never `rm -rf`) and the files it created under `$TMPDIR` outside `$TMPDIR/pi-reports/`, without asking (`.pi/SYSTEM.md`, standing approval (e)) | excluded: the agent lists them for the human>. Every other destructive action still asks.

## Expected blockers and sanctioned workarounds

- <expected blocker with its exact symptom, quoted> → <the workaround the agent may run instead>
- <or "none anticipated">

## Live-config operations allowed

- <no — default: report NEEDS_HUMAN instead of running them | yes — the exact list: e.g. `npm run pi:sync-global` (push), `npm run pi:pull-global`, a package install, a TUI restart>

## Deliverables

- <the exact file paths to create or change>

## Done signal

<the line, artifact, or sentinel that means finished — e.g. "the final report names both file paths and the gate output", a sentinel string, an exit code>
