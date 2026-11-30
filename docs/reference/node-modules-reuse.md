# Research: reuse node_modules across Orca worktrees

Date: 2026-11-30. Goal: fewer new files per worktree (Microsoft Defender scans every file written; about 2.8 cores).

## How Orca sets up a worktree
- Setup hooks live in the repo record, `hookSettings` (`orca repo list --json`): `mode: auto`, `setupRunPolicy: run-by-default`, `scripts.setup: ""`, `scripts.archive: ""`.
- The Orca app bundle names the hook file `orca.yaml` (strings in `app.asar`: "orca.yaml archive hook skipped..."). `scripts.setup` in the settings UI has the same shape. No repo has an `orca.yaml` today.
- Result today: no install runs on worktree creation. Agents run `npm ci` / `bun install` by hand, each time.
- pi-coding-agent has `commandSourcePolicy: local-only`. Unverified: whether it means a repo `orca.yaml` is ignored for this repo. Safe path: set the setup script in Orca's repo settings (human step); also ship an `orca.yaml` for repos where it is honored.

## Per repo
| Repo | Manager | Layout | Notes |
|---|---|---|---|
| pi-coding-agent | npm (`package-lock.json`) | single package, 318 MB | `postinstall` = `tsx scripts/patch-retry.ts` edits `node_modules/@earendil-works/pi-ai/dist/...` in place (and the global `pi`). No absolute paths baked in. |
| software-factory | npm (`package-lock.json`; an untracked `pnpm-lock.yaml` also exists) | single package, 380 MB | Main's `node_modules` changes under active use (mtime today). No postinstall. |
| mate-cli | bun (`bun.lock`), workspaces `apps/*`, `packages/*` | 1.2 GB, isolated linker: `node_modules/.bun/<pkg>@<ver>/...` | `apps/mate-cli/node_modules/@uniqbit/mate-core -> ../../../../packages/mate-core` is a RELATIVE link into the workspace. Each workspace has its own `node_modules`. |

## Findings that drive the design
1. A link to MAIN's `node_modules` is unsafe for mate-cli: per-workspace links resolve through the symlink's real path into main's source (correctness bug). Single-package repos have no such links.
2. A link to main's tree also ties worktrees to whatever main's `node_modules` holds now (may differ from main's lockfile, may be mid-install). A tree keyed by lockfile hash cannot drift.
3. Moving a finished `node_modules` (same-volume rename) creates zero new files. The first install writes the files once; every later worktree writes one symlink.
4. Defender assumption ("copy or clone still scans"): not measured. The measurement command was denied in this session and the host is loaded (45 sessions, load 35+), so a CPU delta would be noise. Recorded as unverified. The design does not depend on it: linking creates no files.

## Decision (per repo)
- **pi-coding-agent: B (adopt into a hash-keyed shared cache, symlink).** Single package, no workspace links.
- **software-factory: B**, same script copied in, after pi-coding-agent is verified.
- **mate-cli: C (keep installing).** Workspace `node_modules` hold relative links into the checkout; a shared tree would resolve workspace imports to another checkout's source. A per-workspace recreate scheme costs more than it saves for now.

## Rejected
- **A (symlink to main's node_modules):** couples worktrees to main's mutable state; an install in main changes every worktree; nothing guarantees main's tree matches its lockfile.
- **cp / clone from main or cache:** still writes N files that Defender scans (unmeasured).
- **Read-only chmod of the whole cache:** breaks tools that write `node_modules/.vite` or `.cache`. Only package dirs become read-only; dot-dirs stay writable.

## Design: `scripts/link-node-modules.sh`
Key = sha256(package-lock.json + node major + platform-arch). Cache: `${WT_DEPS_CACHE:-~/.cache/wt-deps}/<repo>/<key>/node_modules` (`<repo>` from the git common dir).
1. No lockfile: run the install command, exit.
2. `node_modules` is a symlink to this key: nothing to do.
3. `node_modules` is a symlink to another key (lockfile changed): remove the link only, continue.
4. `node_modules` is a real dir: leave it (never clobber a manual install), exit 0.
5. Cache hit: symlink.
6. Cache miss: run `${WT_DEPS_INSTALL:-npm ci}`, then `mv node_modules` into the cache (rename, no new files), make package dirs read-only, symlink back. Two racing installs: the loser keeps its own real dir.

Rollback: `rm node_modules && npm ci`. To delete a cache entry: `chmod -R u+w <dir>` then remove it.

## Tests (TDD, `test/link-node-modules.test.ts`, fake `npm` on PATH)
- miss: installs, node_modules is a symlink into the cache
- hit: no install call, symlink created
- lockfile change: old link dropped, new key installed
- second run is a no-op
- real dir left untouched
- no lockfile: install runs, no link
- cache package files are not writable

## Operations
- Cache: `~/.cache/wt-deps/<repo>/<hash>/node_modules`. Delete an entry with `chmod -R u+w <dir>` then remove it. No automatic pruning.
- A manual `npm ci` / `npm install` in a linked worktree fails with `EACCES` and leaves the cache unchanged (tested). To change dependencies: `rm node_modules`, edit, `npm install`, rerun the script after the lockfile changes.
- Package dirs in the cache are read-only. `npm run pi:patch-retry` cannot rewrite them; the postinstall patch is applied once during the first install.
- Orca: the repo's `hookSettings.scripts.setup` is empty today. `orca.yaml` ships the hook; if Orca ignores it for this repo (`commandSourcePolicy: local-only`), paste `bash scripts/link-node-modules.sh` into the repo's setup script in Orca settings.
