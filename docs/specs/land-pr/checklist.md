# Preflight checklist — land_pr build (2026-12-18)

Built from the spec (section 3 criteria, section 4 Validate lists, section 7 manual checks, section 9 Definition of Done), the delegated brief and the diff against `main` at `9753e29`. Every `agent` item ran in this session on the final code; the gate output is quoted at the end. "Not checked: outside this task" — nothing: the change set is the spec's Modify list plus this folder.

| # | Check → expected | Owner | Status | Evidence |
| --- | --- | --- | --- | --- |
| 1 | Step 1: `npm test -- test/run-outside-sandbox.test.ts` passes, file not in the diff (AC19) | agent | pass | in the gate run with `PI_TEST_SANDBOX=1`; `git diff --stat main -- test/run-outside-sandbox.test.ts` empty |
| 2 | Step 1: `npm run typecheck` → exit 0 | agent | pass | `[gate] typecheck: exit 0` |
| 3 | Step 1: `runArgv` — argument list without a shell, scrubbed environment, group kill, tail cap | agent | pass | `test/land-pr-tool.test.ts` block `runArgv`, 8 cases; review A's hostile-input probe (nothing executed) |
| 4 | Step 2: `npm test -- test/sync-pi-config.test.ts` passes with the new cases (AC20) | agent | pass | in the gate run; block `sync --json` 7 cases; the 79 existing cases unchanged; review A's scratch probe: stdout is one JSON object, text mode unchanged |
| 5 | Step 3: `npm test -- test/land-pr.test.ts` passes (AC2b, AC3, AC4, AC7, AC9, AC12–AC15, AC18) | agent | pass | in the gate run; 132 cases |
| 6 | Step 4: `PI_TEST_SANDBOX=1 npm test -- test/land-pr-tool.test.ts` passes (AC1, AC2, AC5, AC6, AC8, AC10, AC11, AC16, AC16a, AC17) | agent | pass | in the gate run; 83 cases; the worker's last single run: `Tests 83 passed (83)` |
| 7 | Step 5: `PI_TEST_SANDBOX=1 npm run gate -- --expect-drift` → 3 of 3 (AC21) | agent | **fail** | `[gate] 1/3 checks failed: test` — typecheck 0, smoke 0, tests 7552 passed, 1 failed, 16 skipped; the one failure is `test/tool-schemas.test.ts › names every extension file that registers a tool`, a drift guard outside this change's file list (it keeps its own list of tool-registering extensions). `fixed:` the spec names `npm run gate`; the brief's form with `-- --expect-drift` was used. |
| 8 | Step 5: `npm run changelog:check -- --since 2026-12-18` → no missing line | agent | pass | `ok: 3 merged pull requests since 2026-12-18 have a line`, exit 0 |
| 9 | Scope: only the Modify list plus this folder changed; every Forbid path untouched | agent | pass | `git status --short`: the 18 Modify-list files; `git diff --stat main -- <the six Forbid paths>` empty |
| 10 | Invariants of section 5: what was seen is what runs; nothing forced; merged code not run under the approval; one dialog per call; repository files add no commands | agent | pass | tests named in rows 5 and 6; 20 adversarial probes and 21 review probes, each "ran something not shown: no" |
| 11 | Docs: no model ids, every `$skill` reference resolves, every extension file has its bullet | agent | pass | `test/docs-model-drift.test.ts`, `test/gate-docs.test.ts`, `test/extensions-index.test.ts` in the gate run |
| 12 | Example config parses and follows the folder's placeholder convention | agent | pass | `node -e 'JSON.parse(...)'` no output; key `~/Projects/<org>/<repo>` |
| 13 | No customer names and no personal absolute paths in tracked files | agent | pass | search over the change set and this folder: 0 hits |
| 14 | Stale docs outside the file list | agent | reported | `scripts/sync-pi-config.md` (command list lacks `--json`), `examples/machine-config/README.md` (no row for `land-pr.json`), `docs/setup.md` (no step that installs the landing config); not fixed, outside the scope |
| 15 | MV1: land this PR the old way, then the next real PR with `land_pr`: one dialog, no card, main on the merge commit, global copy synced, branch and worktree gone | human: needs a real merge | dry-run ok | the tool's happy-path test lands a scratch pull request end to end; a session started before the sync does not load the new extension |
| 16 | MV2: call `land_pr` from a worker pane → `NEEDS_HUMAN`, no dialog | human: needs the synced extension | dry-run ok | `land_pr gate` block, six AC1 cases |
| 17 | MV3: push a new commit while the dialog is open, then approve → nothing merges, both commits named | human: needs a real pull request | dry-run ok | `AC10: a head commit that changes before the merge stops and names both commits`; adversarial probe 1 |
| 18 | MV4: an uncommitted file under `.pi/` in the main checkout is listed separately | human: needs the synced extension | dry-run ok | `foreign sync files (AC7)`; review B probe 1 |
| 19 | MV5: a repository without a config entry lands with merge, fast-forward and cleanup only | human: needs a second repository | dry-run ok | `AC18: no config runs merge, fast-forward and cleanup only` |
| 20 | MV6: `npm run weigh` → record the fixed-context change | human: it runs only outside the sandbox | not run: the brief allows no outside-sandbox call | run `npm run weigh` in a normal terminal in the main checkout after the sync |
| 21 | MV7: after three landings, one `land` attempt per pull request in the audit file | human: needs three landings | dry-run ok | `AC17: the audit file holds the attempt line before the run and one land line per step` |
| 22 | MV8: a dialog with 30 or more sync files renders and scrolls | human: the TUI | dry-run ok | the message is multi-line, one item per line, PR files capped at 100 names |
| 23 | MV9: a PR that changes a file under `.pi/extensions/` → no sync, the result prints the command, the dialog names the file first | human: needs the synced extension | dry-run ok | `AC6a/AC6c` and the `AC6c: … already merged …` case; adversarial probe 8; review B probe 9 |
| 24 | MV10: the factory orchestrator session counts as human | human: another session | not run: needs that session | unverified |
| 25 | Done: one real PR landed with one dialog | human | not run: MV1 | — |
| 26 | The landing config exists on this machine | human: agents cannot write `~/.config` | not run | copy `examples/machine-config/land-pr.json` to `~/.config/pi/land-pr.json` and replace the placeholder key with the real folder; without it `land_pr` lands without sync and after-commands |
| 27 | Follow-up outside the file list: one entry for `land-pr.ts` in the registrar list of `test/tool-schemas.test.ts` | human: a scope decision | dry-run ok | a scratch script loaded the extension with a fake runtime: it registers exactly `land_pr`, sequential, a plain object schema with `pr` only and `additionalProperties: false` (406-character description), which is what that test's other two cases check |

Counts: 12 pass, 1 fail (row 7), 1 reported (row 14), 9 dry-run ok, 4 not run (rows 20, 24, 25, 26).

## Gate output (this run, final code)

```
[gate] typecheck: exit 0
[gate] test: exit 1
 Test Files  1 failed | 146 passed (147)
      Tests  1 failed | 7552 passed | 16 skipped (7569)
   Duration  147.36s
 FAIL  test/tool-schemas.test.ts > repo tool schemas > names every extension file that registers a tool
[gate] smoke: exit 0
Extension copy drift: land-pr.ts is missing in the global copy
Extension copy drift: lib/land-pr.ts is missing in the global copy
Extension copy drift: lib/outside-run.ts is missing in the global copy
Extension copy drift: run-outside-sandbox.ts differs from the global copy
Warning (expected drift): 4 extension file(s) out of sync with the global copy — run npm run pi:sync-global.
Smoke check passed.
[gate] 1/3 checks failed: test
```
