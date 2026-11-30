# wt-deps: reuse installed dependencies across git worktrees

Date: 2026-11-30. Goal: fewer new files per worktree. Microsoft Defender scans every file written; a fresh `npm ci` writes about 20k.

## What it is
- One tool, `wt-deps`, source `scripts/wt-deps.sh`, installed to `~/.local/bin/wt-deps` by `scripts/wt-deps-install.sh`.
- One adapter per ecosystem, one cache: `~/.cache/wt-deps/<repo>/<hash>/`. Today: Node. Others are listed below with the reason each is in or out.

## Hook point (why this one)
- Orca has no global setup hook. Setup scripts are per repo (`orca repo list --json` → `hookSettings.scripts.setup`); the CLI cannot set them, and for repos with `commandSourcePolicy: local-only` the repo's `orca.yaml` is ignored.
- So the tool runs where every agent starts, whatever the repo:
  - Pi: extension `.pi/extensions/wt-deps.ts` (`session_start`), installed to `~/.pi/agent/extensions/`.
  - Claude Code: a `SessionStart` entry in `~/.claude/settings.json` (`scripts/wt-deps-install.sh --claude-hook`).
- Both call `wt-deps --hook`: only in a linked git worktree, links on a cache hit, never installs, always exits 0. On a miss it prints one line telling the agent to run `wt-deps` instead of `npm ci`. That first run installs and fills the cache. Why not install in the hook: it runs outside the agent's sandbox, and opening an unknown repo would run its install scripts unasked.
- A repo may also call `wt-deps` from its Orca setup script (`orca.yaml`) to install before any agent starts.

## Node adapter
- Lockfile picks the manager: `package-lock.json` (npm ci), `pnpm-lock.yaml`, `bun.lock`/`bun.lockb`, `yarn.lock` v1. Two managers, or yarn berry: skipped.
- Node is found on PATH, else in the newest `~/.nvm` version, Homebrew or `/usr/local` (agent and Orca setup shells are non-interactive and often lack nvm); if absent the adapter skips. Never keyed on an unknown node.
- Key = sha256(lockfile + node major + platform) (+ manager name unless npm). Native addons differ per node major, so it is in the key.
- Cases, in order: real `node_modules` → no-op. Link into our cache for this key → no-op. Link into our cache for another key → drop the link only. Foreign link → untouched.
- Not shared (ensure mode runs the normal install; hook mode does nothing): `workspaces`, `pnpm-workspace.yaml`, `lerna.json`, `file:`/`link:`/`portal:`/`workspace:` dependencies. Reason: a workspace package is a link back into the checkout; a shared tree would import another checkout's source.
- Post-install probes, each fails safe (keep a local copy, cache nothing): a symlink in the tree that resolves outside it; the checkout path inside `.bin` (pnpm and bun shims hard-code it).
- Files an install writes outside `node_modules` (for example `.pi/npm`) are reported, not blocking: they are absent in a linked worktree, never wrong.
- The cache is read-only except top-level dot entries. A manual `npm install` in a linked worktree fails with `EACCES` and leaves the cache alone. To change dependencies: `rm node_modules`, edit, `npm install`, then rerun `wt-deps`.

## Other ecosystems
| Ecosystem | Verdict | Why |
|---|---|---|
| Go | nothing to do | Modules and build output live in the user-global `GOMODCACHE` / `GOCACHE`. No repo here has a `vendor/` dir. |
| Python (`.venv`, uv) | skipped | Measured 2026-11-30: `uv sync` of requests+pydantic gives 348 entries in `.venv` with the default clone mode and 348 with `UV_LINK_MODE=symlink` (254 of them links). uv's link modes keep one entry per file, so file-create count, the load driver here, does not drop. A real saving needs per-package directory links plus local `bin/` scripts and `.dist-info`; not proven safe, not built. Only `regiomanager` (uv) uses Python. |
| PHP composer `vendor/` | skipped | `composer` is not installed on this machine, so no autoloader behaviour could be tested. A whole-`vendor` link is unsafe (autoload paths derive from the real path, so the project's own `src` would resolve inside the cache). Per-package links under a local `vendor/composer` may work but are unproven; shopware also uses path plugins. Not built. |
| Rust, Gradle, Maven, Ruby | not present | No `Cargo.toml`, `pom.xml`, `build.gradle` or `Gemfile` in `~/Projects` at depth 3. Rust would need a shared `CARGO_TARGET_DIR`, which serialises parallel builds; Gradle and Maven already use global caches. |

## Orca's native sharing, compared
Source: orca.dev/docs/model/worktrees, "Shared directories & gitignored files" (read 2026-11-30).

| Mechanism | What it does | Fit |
|---|---|---|
| Worktree Shared Paths (Settings → Repository, per user) | Clone-copies (APFS) or symlinks paths from the primary checkout | Pure caches only |
| `worktree.sharedDirectories` in `orca.yaml` | Symlinks gitignored dirs that exist in the primary checkout | Pure caches only |
| `.worktreeinclude` | Copies gitignored files per worktree | Local config and secrets; not dependencies |

- Test result: the installed Orca (1.4.283) does not contain these features (`sharedDirectories` and `worktreeinclude` do not appear in its `app.asar`). A branch with `worktree.sharedDirectories` created no link, on `pi-coding-agent` (`commandSourcePolicy: local-only`) and on `software-factory` (default policy) alike. So whether `local-only` blocks it is untested; retest after an Orca update.
- Why not for dependency folders: they link to the primary checkout's live tree. That tree can differ from the worktree's lockfile, and an agent's install in any worktree mutates it for all. wt-deps keys by lockfile hash and keeps the cache read-only.
- Use native sharing for tool caches that are safe to share and write-tolerant (for example `.cache`), once the Orca version has it. Keep wt-deps for `node_modules`.

## Revert
- Remove the hooks: `scripts/wt-deps-install.sh --uninstall` (backups stay in `$TMPDIR/wt-deps-backup/`).
- A linked worktree to a normal install: `rm node_modules && npm ci`.
- Delete a cache entry: `chmod -R u+w <dir>`, then remove it. No automatic pruning.
- Opt out for one session: `WT_DEPS_DISABLE=1`.
