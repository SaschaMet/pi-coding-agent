# Changelog

Notable changes to this repository, newest first. Every PR adds one entry under the date it merged.

## 2026-12-07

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