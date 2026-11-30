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
| Python (`.venv`) | not yet | See follow-up PR. |
| PHP composer `vendor/` | not yet | See follow-up PR. |

## Revert
- Remove the hooks: `scripts/wt-deps-install.sh --uninstall` (backups stay in `$TMPDIR/wt-deps-backup/`).
- A linked worktree to a normal install: `rm node_modules && npm ci`.
- Delete a cache entry: `chmod -R u+w <dir>`, then remove it. No automatic pruning.
- Opt out for one session: `WT_DEPS_DISABLE=1`.
