# Skill permissions example

`pi-permissions.json` lets a skill list the outside-sandbox commands it needs. A human approves the list once in `/skill-import`. After that, `run_outside_sandbox` runs those commands with no dialog while the skill is loaded in an interactive lead session. Full rules: `docs/reference/gates-and-guards.md`, section "Skill permissions".

## Authoring note

1. Put `pi-permissions.json` next to the skill's `SKILL.md`. The audit tree hash covers it, so any edit un-trusts the skill until `/skill-import --reaudit <name>`.
2. List the narrowest form that keeps the skill working: one `prefix` per script subcommand the skill really calls (`node --use-env-proxy {skillDir}/scripts/tracker.ts sum`), not the bare script. Use `exact` when the whole command never changes.
3. `{skillDir}` is the skill folder's real path (no symlink). In `SKILL.md`, tell the model to call `run_outside_sandbox` with exactly that form. A symlinked, `~` or quoted variant falls back to the dialog. A `prefix` must start a script inside `{skillDir}` (directly or through an interpreter); write any other command as `exact`.
4. Keep `( ) ; & | < > \` out of the arguments the skill passes, or the command falls back to the dialog.
5. A nested `pi -p` helper needs `--no-session --no-extensions -e builtin:mcp --no-skills` (optionally one `--model <provider>/<id>[:<level>]`), a `--tools` list of exact `mcp__<server>__<tool>` names only (no file tools), and `cwdRoots`. It gets its working folder through the tool's `cwd` parameter, never `cd … &&`.
6. Version 1 has no read paths, write paths or subagent grants.

## The example

`pi-permissions.json` here has the shape of a skill that books time: two script subcommands with any working folder, and one read-only JIRA helper limited to one project folder. `test/skill-permissions.test.ts` parses it, so it stays valid.
