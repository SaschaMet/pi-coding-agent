# AGENTS.md — test

Local work contract for `test/`. Parent contracts above still bind; this file controls local details.

## Purpose

Vitest unit + integration suites for guards, sync, delegation policy, spec scope, trust loading, agent config, and package scripts. Uses a fake-PI harness to exercise extensions without a live runtime.

## Ownership

- `helpers/fake-pi.ts` — `createFakePi()`: the fake PI runtime (`exec`, event bus) for extension tests. Canonical test double.
- One file per feature: `gates`, `read-boundary-guard`, `write-boundary-guard` (both test the merged `read-boundary-guard.ts`), `spec-scope`, `subagent-delegation-policy`, `sync-pi-config`, `agent-config`, `package-scripts`, `add-coding-standard-quality-guard`, `run-outside-sandbox`, `delegations`, `config-write-guard-delegations`, `cmux-escape`, `gate`, `gate-docs`, `delegated-brief-mode`, `git-worktree-tool`, `worktree-readiness`, `seatbelt-rule-limit`, `skill-files` (the generic skill-structure check: frontmatter parses, name matches the folder, description limits, relative links resolve).

## Local Contracts

- Use `createFakePi` for extension tests; do not start a real PI session in unit tests.
- Fail-safe assertions: assert the guard blocks the disallowed action AND allows the allowed one. Test both paths.
- Tests are self-contained and deterministic: build a tmp dir (`fs.mkdtempSync`), clean up, and never depend on real `~/.pi/agent` state.
- Tests prove behaviour, not config: a config change (a model id, a limit, a wording) touches no test. Logic tests use synthetic fixtures and assert decisions; values a test needs (limits, names, routes) are read from the module under test. Live config is read only by drift or invariant tests that check structure and referential integrity.
- Keep tests colocated by feature, mirroring the subject name (`test/<feature>.test.ts`).

## Work Guidance

- Canonical harness patterns: `test/helpers/sync-pi-config.ts` (`setupRoots` + `writeJson`) and `test/gates.test.ts` (`withGit` + `runAgent`).
- When you change a guard/extension, update its test in the same change (TDD per the root workflow).
- Full-suite lock: `npm test` and `npm run test:coverage` run through `scripts/test-run.ts`. A full run (no test files named) takes a machine-wide lock, so full runs from several sessions take turns instead of overloading the machine. A waiting run prints a line naming the holder's pid, cwd and age, and fails after 20 minutes. Runs that name test files never wait. `PI_TEST_LOCK=off` skips the lock; `npx vitest run` bypasses it. Tests of the lock use a temp lock folder, never the real one.
- Inner loop: while coding, run only the touched test files (`npx vitest run <files> --configLoader runner`) or the tests that import the changed sources (`npx vitest related <changed source files> --run --configLoader runner`). The full suite (`npm test`) runs once, in the gate. Why: the full suite is the slow check; current wall times and the slowest files are in **Test speed** below.

## Test speed

- 2026-12-07 (plan-skill wave), full `npm test` at 8 workers: before the speed-up 175-184 s wall at load 34-72 with 8-9 `TestTimeoutError` per run, all in spawn-heavy files; after, 90-115 s wall at load 15-29 with 0 timeouts. The real wins are the explicit 120 s timeouts on the real-spawn cases and fewer subprocess spawns (sync-pi-config file-list cases now call the exported functions; the ownership walk keeps its full coverage with a cheap precheck); the wall-time drop is partly the lower machine load (15-29 vs 34-72), not concurrency — the sync-pi-config dry-run cases run serially because `runSyncScript` is synchronous. A bare `tsx` start measured 8-11 s at load 72 (under 1 s idle), so every subprocess spawn is load-amplified and the 5 s default timeout was too tight for a real spawn. No case removed, no process shared, no global timeout raised.
- Slowest files before the 2026-12-07 speed-up (sum of per-test times, junit): `smoke` 252 s, `sync-pi-config.dry-run` 139 s, `sandbox-bash.integration` 99 s, `sync-pi-config` 76 s, `git-pointer-check.script` 61 s, `skill-audit-gate` 58 s, `git-worktree-tool` 56 s, `sandbox-bash` 53 s, `wt-deps.layouts` 49 s, `stick-animation` 39 s. `smoke` is untouched by design (its six cases are the gate's own end-to-end check and already run concurrently).
- Slowest files, measured 2026-12-03 at 2 workers before the earlier speed-up: `security-parity` 65 s, `sandbox-bash` 33 s, `wt-deps` 25 s, `git-worktree-tool` 23 s, `smoke` 22 s, `wt-deps-install` 21 s, `stick-animation` 17 s. Almost all of it is test bodies waiting on child processes or real timers.
- Spawn-heavy tests: spawn asynchronously and let independent cases overlap. Each case still runs its own real process and asserts on its own result; nothing is sampled or shared.
  - Few cases (`smoke.test.ts`, `stick-animation.test.ts`): async `spawn` in a promise, `describe.concurrent`, and `({ expect })` from the test context. `vitest.config.ts` sets `maxConcurrency: 8`. Cleanup that an `afterEach` did moves to `afterAll`, because an `afterEach` would delete fixtures another case still uses.
  - Hundreds of table cases (`security-parity.test.ts`): queue every spawn in `beforeAll` through a pool of 8, in case order; each `it` awaits its own result. This avoids hundreds of concurrent tasks and keeps the per-case report.
  - Concurrent cases must not share a mutable fixture (a scratch repo they change, `process.env`, a record folder). A suite that does (`wt-deps`, `git-worktree-tool`, `sandbox-bash`) stays serial.
- Real timeouts: never wait out a production timeout. Add a test-only env override that can only shorten it, read per call, and documented as test-only in `docs/reference/configuration.md`. Pin the production default with its own test. Example: `WT_DEPS_HOOK_TIMEOUT_MS` in `.pi/extensions/wt-deps.ts`.

## Worktrees

- The git_worktree tool links `node_modules/` and `.pi/npm/` and copies `graphify-out/graph.json` from the main checkout into every worktree it adds, so `npm run typecheck` and `npm test` run there; remove unlinks both links first. Sandbox bash cannot create the `.pi/npm` link itself (writes under `.pi` are denied) — use the tool.
- `.gitignore` spells both without a trailing slash (`.pi/npm`, not `.pi/npm/`): a slash-terminated pattern matches directories only, never a link, and the link then shows untracked and blocks `git worktree remove`.
- Outside-cwd fixtures in `read-boundary-guard.test.ts` live in `os.tmpdir()` with the temp exemption mocked off. Never move them under the repo: when the repo is itself a linked worktree, `isWithinMainCheckout` exempts every repo path from the prompt, and the outside-cwd tests stop testing what they claim.
- `npm ls` in a worktree reports linked packages as `extraneous` because `node_modules` is a link into the main checkout; that is cosmetic.
- The write-reach fixtures (like the outside-cwd ones) live in `os.tmpdir()` with the temp exemption off, never under the repo.
- `npm test` works in a sandboxed worktree: the package script already passes `--configLoader runner`. For a subset, run `npx vitest run <files> --configLoader runner --maxWorkers=8` and keep the flag: vite's default loader writes its bundled config to `node_modules/.vite-temp` through the link, which the sandbox denies (`Startup Error … EPERM`); the runner loader skips that write.
- A sandboxed vitest run in a worktree prints an `fsModuleCache … EPERM` warning: the cache write follows the link into the main checkout, outside the worktree session's write roots. The warning is cosmetic; the run still passes.
- A worktree created before the links existed may hold a real `node_modules` folder from a vitest cache run. From an unsandboxed shell: remove it and let a fresh `git_worktree add` create the links, or link both folders by hand.

## Verification

- `npm test`
- `npm run test:coverage` (v8 coverage)

## Child DOX Index

- None.
