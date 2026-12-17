# AGENTS.md — scripts

Local work contract for `scripts/`. Parent contracts above still bind; this file controls local details.

## Purpose

Dev utilities outside the runtime: bidirectional config sync (`.pi/` ↔ `~/.pi/agent`), an extension smoke check, Docker sidecar lifecycle (headroom, hindsight, presidio, MCP gateways), sandbox probes, and worktree tooling.

## Ownership

- `patch-retry.ts` — re-applies the pi-ai retry-backoff cap (60s from 5th retry) and makes `upstream stream interrupted` retryable after every `npm install`; warns instead of failing on a read-only global install; runs as `postinstall` + `npm run pi:patch-retry`. See `test/patch-retry.test.ts`.
- `pi-package-patches.ts` — `check` / `apply` for the `.pi/patches/<pkg>/*.patch` files that re-apply local edits to packages under `<agentDir>/npm/node_modules`, the project's `<project>/.pi/npm/node_modules`, and the release install `<agentDir>/install/releases/<version>/node_modules` that `pi` on PATH runs from; exit 0 applied or absent, 1 needed, 2 conflict. Logic lives in `.pi/extensions/lib/package-patches.ts`. Separate from `patch-retry.ts` on purpose. See `test/package-patches.test.ts`.
- `sync-pi-config.ts` (+ `sync-pi-config.md`) — managed sync of the `.pi/` tree: exclusions, extension pruning, settings/mcp merge, `SYSTEM.md → CLAUDE.md` copy, file modes on push, and the security policy check before push. A dry run with an unreadable `~/.claude/CLAUDE.md` prints one notice and continues; a push still fails.
- `model-field-set.ts` — sets one allow-listed non-secret field in `~/.pi/agent/models.json` (for example `maxTokens`), for the human to run in a normal terminal; agents are denied that file because it holds plain-text keys, and the deny stays. Refuses routing fields (`baseUrl`, `api`, `headers`, …) and secret fields (`apiKey`): a tampered `baseUrl` would route every later prompt to an arbitrary endpoint, and no key is needed for that. Validates before writing; writes atomically (temp file in the same directory plus rename) and keeps the original file mode. No backup file on purpose: a `models.json.bak` is not in the sync's `EXCLUDED_TOP_LEVEL_PATHS`, so a pull would import it into the repo and could commit the keys. See `test/model-field-set.test.ts`.
- `cache-warm-metadata.sh` — sets the `promptCache` TTL metadata (both tiers, 900 s) that pi's cache warmer needs for the subscription providers, in the same models.json under `modelOverrides`: glm-5.3/5.4 under `zai`/`zai-coding-cn` (skipped when a provider entry is absent) and the three Claude models under `claude-bridge` (section created when missing — the bridge models come from the extension, not models.json). `--cache-control` additionally sets `compat.cacheControlFormat` (Anthropic-style cache_control markers) on the glm models only — an A/B experiment, z.ai honoring it is unverified. Human-run in a normal terminal; `--remove` deletes exactly this script's keys (whole model entries, so promptCache and compat go together). Same doctrine as `model-field-set.ts` (`promptCache` is on its refused list, hence this separate script): never echoes the file, validates before and after, atomic temp+rename, keeps the mode, no backup (the printed old `modelOverrides` is the undo record). See `docs/setup.md` step 6.14, `test/cache-warm-metadata.test.ts`.
- `wt-deps.sh` — machine-wide dependency reuse across git worktrees (installed as `~/.local/bin/wt-deps` by `wt-deps-install.sh`). First install per lockfile hash moves into `~/.cache/wt-deps/<repo>/<hash>/` and is symlinked; later worktrees only link (no new files for antivirus to scan). `--hook` mode (Pi extension `.pi/extensions/wt-deps.ts`, Claude SessionStart) links on a cache hit and never installs. Workspaces and `file:`/`link:` deps are not shared. See `docs/reference/wt-deps.md`, `test/wt-deps.test.ts` (ensure mode), `test/wt-deps.layouts.test.ts` (hook mode, layouts).
- `wt-deps-install.sh` — installs the tool and Pi extension; `--claude-hook` adds the Claude Code SessionStart hook; backs up what it overwrites to `$TMPDIR/wt-deps-backup/`; `--dry-run`, `--uninstall`. Own installer: it never runs `pi:sync-global`.
- `worktree-gc.sh` — conservative cleanup of stale linked git worktrees under the scan roots (default `$HOME/Projects`); dry run unless `--apply`. Removes only clean, unlocked, merged-or-pushed, idle worktrees via `git worktree remove` without `--force`; never deletes branches, never fetches. See `docs/reference/worktree-gc.md`, `test/worktree-gc.test.ts`.
- `worktree-gc-install.sh` — copies `worktree-gc.sh` to `~/.local/bin/worktree-gc` and installs the launchd agent `com.pi.worktree-gc` (daily 09:30, log in `~/Library/Logs/pi-worktree-gc/`); `--dry-run`, `--no-load`, `--uninstall`. The job runs the installed copy, not the repo file.
- `smoke.ts` — extension/resource discovery smoke check; collects every failure and throws once at the end. `--expect-drift` (or `SMOKE_EXPECT_DRIFT=1`) downgrades extension-copy drift to a warning; all other checks still fail.
- `weigh.ts` — `npm run weigh`: measures fixed context, settled startup median, guard-code and test lines; never edits config. Also loads itself into the measured session as an extension with one `weigh-dump` command. See `test/weigh.test.ts`.
- `gate.ts` — runs `npm run typecheck`, `npm test`, `npm run smoke` in order, all of them regardless of earlier failures; prints each exit code; exits non-zero if any failed. `--expect-drift` forwards to smoke only.
- `test-run.ts` — the `npm test` / `npm run test:coverage` wrapper: runs `vitest run --configLoader runner` with the caller's arguments, takes the full-suite lock first when no test files are named, releases it on exit and on SIGINT/SIGTERM/SIGHUP. `PI_TEST_LOCK=off` skips it. See `test/test-run.test.ts`.
- `test-lock.ts` — the lock library behind it: atomic `mkdir` lock folder with an `owner.json` record, stale takeover (dead pid, over 30 minutes, or a bare folder over a minute old), token-guarded release. The one script that another script imports. See `test/test-lock.test.ts`.
- `changelog-line.ts` — owns the changelog line format (`- #<n> — <title>. <what changed>` under a `## YYYY-MM-DD` heading); idempotent insert under the merge date, creating the date heading when it is missing and keeping the file's trailing-newline state; `--date` sets the date by hand, otherwise `gh pr view` reads it. See `test/changelog-line.test.ts`.
- `changelog-check.ts` — read-only companion; lists merged pull requests since a date that have no changelog line; `--input` reads a JSON array so tests make no `gh` call; exit 0 all present, 1 missing, 2 usage. See `test/changelog-check.test.ts`.
- `headroom-up.sh` — brings up the Docker headroom service (`headroom-compose.yml`).
- `hindsight-up.sh` — start the Hindsight memory server without waiting for health; exits 0 when Docker, the iqRouter key, or the API token is missing.
- `presidio-up.sh` — ensures the Presidio PII analyzer for pii-redaction runs (`presidio-compose.yml`); idempotent, returns at once when `/health` answers, always exits 0; `--quiet` for the `agent:private` hook.
- `mcp-gateway-run.sh` / `mcp-gateways-install.sh` — launchd-run shared Docker MCP gateways (one per profile) that `.pi/mcp.json` points at; see `docs/reference/mcp-gateways.md` and `test/mcp-gateways.test.ts`.
- `headroom-log-rotate.sh` — rotates the proxy log inside the headroom container (weekly cron); accepts a local directory argument for deterministic tests (`test/headroom-log-rotate.test.ts`).
- `nono-probe.sh` — proves the nono bash profile: secrets stay unreadable, everyday dev work still runs; `--time` start-up speed, `--docker` docker-guard rules, `--audit-env <root>` relocated dot-env check, `--git-creds`. See `docs/reference/server-procedures.md`.
- `server-env-relocate.sh` — on the Linux server, moves each project's real `.env*` into `~/.secrets/env/<project>/` and leaves a symlink (`--root <dir>`, dry run by default, `--apply`, `--undo`); Landlock cannot hide one file inside an allowed folder. See `docs/reference/server-procedures.md`.
- `git-guards-e2e.sh` — end-to-end check of the macOS gh/ssh guards against real nono; run in a normal terminal, never inside Pi. `git-guards-e2e-profile.ts` renders the session profile it tests against.
- `git-pointer-check.ts` — verifies git worktree pointer files without running git (git follows the very pointers it checks); fails closed non-zero. Run it over a main checkout before trusting a worktree an agent used.
- `check-extension-compat.ts` — checks extensions against the installed pi version ranges; shares the managed/project-only path logic with `sync-pi-config.ts`.
- `shell/pi-update.zsh` — zsh wrapper: runs `pi update` on the global install that sessions load packages from; honors `PI_REAL_BIN`.

## Local Contracts

- `sync-pi-config.ts`: `EXCLUDED_TOP_LEVEL_PATHS` (`auth.json`, `sessions`, `npm`, `models.json`, `trust.json`, `AGENTS.md` top-level) must never be synced or deleted. Keep the list fail-safe (personal/machine data and the project-local root `AGENTS.md` stay out; nested `AGENTS.md` files still sync). pi's self-managed install (`install/` and the `bin/pi` launcher) is preserved by its own rule with the same guarantee: a push never deletes or overwrites it, a pull never imports it.
- Extension directories are pruned from local **only** when the global extension carries a `.pi-managed` marker. Never prune unmarked directories.
- `settings.json` and `mcp.json` are merge-synced, never overwritten: settings keep target-only keys and move the tracked package list between the project's `globalPackages` and the global `packages` key by direction (a project `packages` key stays project-only); mcp merges `mcpServers`. Preserve this.
- Scripts are standalone and independently runnable; no cross-imports between scripts.
- `push` keeps file modes (synced git hooks need their exec bit) and refuses to run when `.pi/security/policy.ts` does not load or its seed-phrase word list is missing or malformed. Sync never writes global git config or `~/.claude/settings.json`.

## Work Guidance

- Docs are colocated: `sync-pi-config.md` documents the sync contract. Keep doc and code consistent.
- When a new machine-generated/personal file appears, add it to `EXCLUDED_TOP_LEVEL_PATHS` and add a test (follow the `trust.json` test pattern in `test/sync-pi-config.test.ts`).

## Verification

- `npm run pi:pull-global` / `npm run pi:sync-global` — exercise sync in both directions.
- `npm run pi:patch-retry` — re-run the retry-backoff patch (also runs on `postinstall`).
- `npm run pi:package-patches -- check` — report patch state for `<agentDir>/patches` (`apply` applies clean ones).
- `npm test` — `test/sync-pi-config.test.ts`, `test/package-scripts.test.ts`, `test/patch-retry.test.ts`.
- `npm run smoke` — runs `smoke.ts`.
- `npm run gate` — runs all three checks; see `gate.ts` above.
- `npm run headroom:up` / `headroom:down` — Docker headroom lifecycle.

## Child DOX Index

- None.
