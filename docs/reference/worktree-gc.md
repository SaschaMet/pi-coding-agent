# Stale worktree cleanup

`scripts/worktree-gc.sh` removes linked git worktrees (made by `git worktree add`) that nobody uses anymore. It is conservative: when in doubt it keeps the worktree and prints why.

## What counts as stale

A linked worktree is removed only if all of these hold. The first failing check becomes the `keep <path>: <reason>` line.

1. It is not locked.
2. Its folder exists and belongs to this repo.
3. It is clean. Modified tracked files and untracked files both count as dirty. Ignored files do not.
4. No operation is in progress (rebase, merge, cherry-pick, revert, bisect, a paused multi-commit sequence).
5. Its commits are safe elsewhere: `HEAD` is contained in the repo's default branch (`origin/HEAD`, else `main`, else `master`), or at least one remote-tracking branch contains it. The job never fetches, so an outdated remote view only makes it keep more.
6. It is idle: the newest of the last commit time and the change times of the worktree's `HEAD`, `index` and `logs/HEAD` is at least N days old (default 14).

7. It holds no other worktree and no nested repo (any `.git` entry below its top level), even in an ignored folder.
8. Its own `HEAD` reflog reaches no commit that a branch, remote branch or tag does not contain (for example a commit made on a detached `HEAD` and left behind). That reflog is deleted with the worktree.

Removal is `git worktree remove <path>` without `--force`. If git refuses, the line reads `keep <path>: git refused (...)`.

Records whose folder was deleted by hand are pruned (`git worktree prune --expire 14.days.ago`; the same N as `--days`). A fresh record survives, in case the folder sits on a drive that is not mounted.

## What is deleted

- The worktree folder, **including everything git ignores in it**: `.env*` files, local databases, `node_modules`, the copied `graphify-out/graph.json`, build output, caches. `git status` does not show them, so the clean check does not protect them.
- Protection against losing a nested repo or nested worktree: a worktree that contains another worktree or any nested repo is kept (`contains another worktree`, `contains a nested repo`).
- Protection against losing commits: the detached-HEAD rule above.
- Stale records (see the 14-day prune expiry above).

To protect a worktree, lock it: `git worktree lock <path>`.

## What is never deleted

- Branches (local or remote).
- Dirty, unpushed or unmerged work.
- Locked worktrees.
- The main checkout of a repo, `/` and `$HOME`.
- Any file by `rm -rf`.

## Which repos are scanned

Folders under each root, at most 4 levels deep, that contain a `.git` directory. A `.git` file marks a linked worktree or submodule, which is never scanned as a repo. `node_modules` and the insides of a found repo are skipped. One failing repo is reported (`error <repo>: ...`) and the others still run.

## Use it

Preview (changes nothing):

```bash
bash scripts/worktree-gc.sh            # or: npm run worktree:gc
bash scripts/worktree-gc.sh --days 30 --root ~/Projects/work
```

Act: add `--apply`. The last line is a summary: `worktree-gc: <n> removed, <m> kept, <k> records pruned (dry run|applied)`. Exit code is 0 when the run completed.

Settings: `--days <n>` or `WORKTREE_GC_DAYS`; `--root <dir>` (repeatable) or `WORKTREE_GC_ROOTS` (colon-separated). Default root: `$HOME/Projects`.

## Install the daily job (macOS)

```bash
bash scripts/worktree-gc-install.sh --dry-run   # preview
bash scripts/worktree-gc-install.sh             # install
```

This copies the script to `~/.local/bin/worktree-gc` and loads `~/Library/LaunchAgents/com.pi.worktree-gc.plist`, which runs `worktree-gc --apply` every day at 09:30 (launchd runs a missed slot after wake). The job uses the installed copy, not the repo file, because it runs outside every sandbox. After you edit the script, rerun the installer.

Change roots or days: set the variables when installing, for example `WORKTREE_GC_ROOTS="$HOME/Projects:$HOME/work" WORKTREE_GC_DAYS=30 bash scripts/worktree-gc-install.sh`.

Uninstall: `bash scripts/worktree-gc-install.sh --uninstall` (the logs stay).

On Linux the installer copies the script and prints a cron line to add.

## Log

`~/Library/Logs/pi-worktree-gc/worktree-gc.log` (stdout and stderr).

## Protect a worktree

```bash
git worktree lock <path> --reason "keep"
git worktree unlock <path>
```
