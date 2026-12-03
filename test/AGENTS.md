# AGENTS.md — test

Local work contract for `test/`. Parent contracts above still bind; this file controls local details.

## Purpose

Vitest unit + integration suites for guards, sync, delegation policy, spec scope, trust loading, agent config, and package scripts. Uses a fake-PI harness to exercise extensions without a live runtime.

## Ownership

- `helpers/fake-pi.ts` — `createFakePi()`: the fake PI runtime (`exec`, event bus) for extension tests. Canonical test double.
- One file per feature: `gates`, `read-boundary-guard`, `write-boundary-guard`, `spec-scope`, `subagent-delegation-policy`, `sync-pi-config`, `agent-config`, `package-scripts`, `add-coding-standard-quality-guard`, `run-outside-sandbox`, `delegations`, `config-write-guard-delegations`, `cmux-escape`, `gate`, `gate-docs`, `delegated-brief-mode`, `git-worktree-tool`, `worktree-readiness`, `seatbelt-rule-limit`.

## Local Contracts

- Use `createFakePi` for extension tests; do not start a real PI session in unit tests.
- Fail-safe assertions: assert the guard blocks the disallowed action AND allows the allowed one. Test both paths.
- Tests are self-contained and deterministic: build a tmp dir (`fs.mkdtempSync`), clean up, and never depend on real `~/.pi/agent` state.
- Keep tests colocated by feature, mirroring the subject name (`test/<feature>.test.ts`).

## Work Guidance

- Canonical harness patterns: `test/sync-pi-config.test.ts` (`setupRoots` + `writeJson`) and `test/gates.test.ts` (`withGit` + `runAgent`).
- When you change a guard/extension, update its test in the same change (TDD per the root workflow).

## Worktrees

- The git_worktree tool links `node_modules/` and `.pi/npm/` from the main checkout into every worktree it adds, so `npm run typecheck` and `npm test` run there; remove unlinks both links first. Sandbox bash cannot create the `.pi/npm` link itself (writes under `.pi` are denied) — use the tool.
- `.gitignore` spells both without a trailing slash (`.pi/npm`, not `.pi/npm/`): a slash-terminated pattern matches directories only, never a link, and the link then shows untracked and blocks `git worktree remove`.
- Outside-cwd fixtures in `read-boundary-guard.test.ts` live in `os.tmpdir()` with the temp exemption mocked off. Never move them under the repo: when the repo is itself a linked worktree, `isWithinMainCheckout` exempts every repo path from the prompt, and the outside-cwd tests stop testing what they claim.
- `npm test` works in a sandboxed worktree: the package script already passes `--configLoader runner`. For a subset, run `npx vitest run <files> --configLoader runner --maxWorkers=2` and keep the flag: vite's default loader writes its bundled config to `node_modules/.vite-temp` through the link, which the sandbox denies (`Startup Error … EPERM`); the runner loader skips that write.
- A sandboxed vitest run in a worktree prints an `fsModuleCache … EPERM` warning: the cache write follows the link into the main checkout, outside the worktree session's write roots. The warning is cosmetic; the run still passes.
- A worktree created before the links existed may hold a real `node_modules` folder from a vitest cache run. From an unsandboxed shell: remove it and let a fresh `git_worktree add` create the links, or link both folders by hand.

## Verification

- `npm test`
- `npm run test:coverage` (v8 coverage)

## Child DOX Index

- None.
