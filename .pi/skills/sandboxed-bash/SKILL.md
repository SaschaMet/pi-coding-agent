---
name: sandboxed-bash
description: Explains what to do when bash runs inside the nono sandbox and a command is blocked — "Operation not permitted", a "bash blocked" message, a "docker refused" line, or a task that needs gh, git push/fetch, npm publish, or a listening port. Use when echo $SANDBOX_RUNTIME prints 1 and a command fails for those reasons, or before starting such a task. Not for permission errors outside the sandbox or for changing the sandbox profile.
---

# Sandboxed Bash

Check first: `echo $SANDBOX_RUNTIME` prints `1` → your bash runs inside nono (the OS sandbox: Seatbelt on macOS, Landlock on Linux). Empty → this skill does not apply.

What the sandbox allows, in short:

- Read and write: the project folder, `/tmp`, `/var/tmp`, `$TMPDIR` (on macOS also `/private/var/folders/…`), the sandbox's own cache folder `~/.pi-sandbox`, and (macOS) cmux's own cache folder `~/Library/Caches/cmux` — but writes to protected config entries under any `.pi` in the project folder are denied (macOS): `.pi/extensions`, `nono`, `security`, `bin`, `npm`, `settings.json`, `mcp.json`, `models.json`, … (full list: `docs/reference/gates-and-guards.md`).
- Read only: your tools and skills under `~/.pi/agent` (including the installed packages in `npm/node_modules`, `extensions` and `local-packages`), plus on the Mac `~/Projects` and the Obsidian vault. The file tools (`read`, `grep`, `find`, `ls`) follow the same read rule, so a path the profile lets bash read, they may read without a prompt. A path a lead granted with `sandbox_grant` is reachable from bash only; the file tools keep their own prompt.
- Network: open. There is no domain allow-list.
- Never readable: `.env` and `.env.*` (not `.env.example`, `.sample`, `.template`, `.dist`, `.defaults`, `.vault`; on the Mac the real temp folder is the one exception, so tests can write fixtures there), `~/.ssh`, `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, `~/.claude/.credentials.json`, `~/.config/gh`, `~/.secrets`. Env vars named like `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`, `*_KEY*`, `*CREDENTIAL*`, `*AUTH*` are removed.
- Docker: only through `docker-guard`, which checks every `docker` call before the daemon sees it.
- GitHub (macOS): `gh` only through `gh-guard`, `ssh` (so `git fetch`/`push` over SSH) only through `ssh-guard`. Only those two sandboxes reach the gh token and the SSH agent. Reads work on any repo; writes only on repos in the human's `~/.config/nono/pi-git-write.json`. With `gh`, name the repo with `-R owner/repo`, pass text with `--body-file -` (stdin — any other `--body-file <path>` is refused by gh-guard), and use `git clone`/`git fetch` instead of `gh repo clone`/`gh pr checkout`. Long bodies: `gh pr create -R owner/repo --title "…" --body-file - <<'EOF' … EOF`. On Linux both stay human steps.
- `sudo`, `su`, `doas`: denied.

On macOS, the session's commands run through one long-lived `nono` (a sandbox runner, started on the first bash command). Each command is still a fresh shell — its own `/bin/bash -c`, so no `cd` or exported variables carry over — and nothing a command starts outlives it: `cmd &` dies when its command ends. A rule change (a `sandbox_grant`, a cwd change) stops commands still running with "sandbox rules changed; command stopped, run it again"; run them again. After a blocked or failed message naming the sandbox runner, retry once, then report.

| Symptom | Cause | Do this |
| --- | --- | --- |
| `Operation not permitted` or a permission error on a path | Outside the profile (nono denial) | Find the rule: `nono why --self --path <path> --op read` (or `--op write`). Move the work to the project or `$TMPDIR`. Never try another path or interpreter to get past it |
| `Operation not permitted` writing under `.pi/<protected entry>` (`extensions`, `nono`, `security`, `bin`, `npm`, `settings.json`, `mcp.json`, `models.json`, … — full list in `docs/reference/gates-and-guards.md`), also when git rewrites those files (`checkout`, `rebase`, `stash pop`, `pull`) or `npm run pi:pull-global` runs | Protected config deny (macOS): files that later sessions load, execute or route are not agent-writable | Do not retry with another tool or interpreter. Stop. Last line `NEEDS_HUMAN: <path> write — <reason>`; the human runs the step in a normal terminal or `pi --no-sandbox` |
| `Operation not permitted` on a path you need to read or write, and you are a lead (a human drives this session) | Lead grant | Call `sandbox_grant {path, access, reason}` for the path named in the error; `access` is `read` (default) or `write`. It applies at once with no owner prompt, for bash only, until the session ends, and shows a notice. macOS write: one git checkout (or a folder inside it) under `~/Projects`; `.git`, `.pi` and `.claude` inside it stay write-denied. Linux: `~/server` only; a plain `.env*` file inside refuses any grant, a `.git`, `.pi` or `.claude` refuses write, the scans re-run before every command, a write grant ends after 60 minutes, and only a write grant lets bash run files there (a read grant cannot). Credentials, Pi data and personal folders (`~/Documents`, `~/Desktop`, …) are refused |
| `NEEDS_LEAD: <missing proof>` from `sandbox_grant`, or you are a worker or subagent | Only a lead may grant | Stop. Last line `NEEDS_LEAD: <path> <read|write>`. The lead grants itself and runs the command itself; a grant never reaches your session |
| `refused: <rule>` from `sandbox_grant` | The grant breaks a rule (protected path, outside the write roots, a `.git` or plain `.env*` file in the folder, over the scan cap) | Stop and report the rule; the human edits `~/.config/nono/pi-local.json` if the reach is wanted. Never try another path |
| Permission error on a `.env*` file | Secrets are unreadable by design | Use `.env.example`, or ask the human for the value. Never copy a secret into the project |
| A path that is not in the profile but the human wants it on one machine | Per-machine reach | Ask the human to add it to `~/.config/nono/pi-local.json` (grants only: extra `read`/`allow` paths). You never write that file. An invalid file blocks bash |
| `Operation not permitted` on `<repo>/.git/config`, `.git/hooks`, a `.git` pointer file, `commondir`, `gitdir`, `.git/modules` (macOS) | Git config, hooks and pointers are write-denied: a planted one would run outside the sandbox | Do not create nested repos or submodules. Make or remove worktrees with the `git_worktree` tool. Git config changes go to the human |
| `Operation not permitted` on `~/.gitconfig`, `~/.config/git/`, or a file a global git config includes | Global git settings are read-only | Ask the human |
| `Operation not permitted` on `<repo>/.git/...` from a linked worktree (`cannot lock ref`, `index.lock`) | A linked worktree may write only worktree records, new objects, and `handsoff/*` / `hill-climb/*` branches | Use one of those branch prefixes; other git writes run in the main checkout |
| `git commit` in a linked worktree prints `error: Unable to create '<repo>/.git/packed-refs.lock': Operation not permitted` | git's cleanup after the commit needs `packed-refs`, which is denied on purpose | The commit succeeded: check `git log -1`. Do not retry |
| `no project access` in the footer or `/sandbox`; `ls .` fails | Pi started in `/`, `$HOME`, `~/.pi`, `~/Library` or `~/.config`: the sandbox grants no project folder | Only temp folders work. Ask the human to restart in a project folder |
| `docker refused: <reason>` (exit 126) | `docker-guard` refused a host-takeover form (host bind outside the project, `--privileged`, `--cap-add`, host namespaces, `-H`, `--volumes-from`, an unknown flag) | Fix the command to match the reason; never look for another way to the Docker socket. A direct socket connection is refused too |
| `NEEDS_HUMAN: … human-only on the server` (docker) | On the server, only `compose up -d/down/ps/logs/pull/restart/build` in the project and `ps`/`logs` are allowed; `exec`, `run`, `cp`, `--env-file` are human-only | Stop. Last line `NEEDS_HUMAN: <what> — <reason>` |
| `NEEDS_HUMAN: docker login/pull for private registries …` or `docker config not rendered` | Credential helpers do not run in the sandbox | Stop with `NEEDS_HUMAN`. The human renders the docker config or pulls outside Pi |
| `bash blocked: nono unavailable (<reason>)` | nono missing, older than 0.82.0, probe failed, profile or `pi-local.json` invalid, or (Linux) a plain `.env*` in the start folder | Stop. Tell the human the reason and the fix (the message names `bash scripts/server-env-relocate.sh --apply` for the `.env` case). `read`, `write`, `edit`, `grep`, `find`, `ls` still work. A worker ends with `NEEDS_HUMAN: install or fix nono — <reason>` |
| `gh refused: <reason>` or `ssh refused: <reason>` (exit 126, macOS) | The guard refused: repo not in the write allowlist, missing `-R owner/repo`, a file flag (use `-`), a URL as write target, a token, account or admin command, a non-git ssh call, a host that is not github.com | Follow the hint in the reason; never retry through another path, binary or interpreter. A repo missing from the allowlist: stop and ask the human; only the human edits `~/.config/nono/pi-git-write.json` |
| `git push` reaches GitHub but it answers `Permission to <repo> denied to <account>` | The guard let it through; the ssh config picked a key of another GitHub account | The fix is a per-account `Host <alias>` block (HostName github.com, `IdentityFile`, `IdentitiesOnly yes`) with pushes through `git@<alias>:<owner>/<repo>.git` — see the GitHub section of `docs/reference/gates-and-guards.md`. Alias setup and key choice are the human's; never widen the nono profile to read private key files |
| `no such identity: <key path>: Operation not permitted` with `Permission denied (publickey)` | The `IdentityFile`'s key is not in the ssh-agent: private key files are sealed by design, the agent signs and `~/.ssh/*.pub` is readable, so a key the agent lacks is never offered | Stop. Last line `NEEDS_HUMAN: ssh-add --apple-use-keychain <key> — the agent must hold the key the .pub matches`. Never widen the profile to read private key files |
| `git push`/`fetch` to an `https://github.com/…` remote asks for a username or fails on credentials | Only SSH remotes go through `ssh-guard`; HTTPS has no credentials in the sandbox | Fetch: `git fetch git@github.com:<owner>/<repo>.git <ref>`. Push: human step (do not rewrite the remote) |
| `git push -u origin <branch>` pushes the branch but prints `could not write config file .git/config: Operation not permitted` (twice: `branch.<name>.remote` and `branch.<name>.merge`) | `-u` saves the upstream in `.git/config`, which is write-denied by design; the push itself succeeded | Harmless noise. Push again with `git push origin HEAD`; to persist the upstream, the human runs `git push -u` once in a normal terminal |
| `npm publish`, a listening port, or (Linux) `gh`, `git push`, `git fetch/pull` over SSH | No tokens, no binding — by design | Unsandboxed one-shot (below) |
| `uv`/`pipx` fails on `~/.cache/uv` or `~/.local` | Tool installs write outside the writable paths | Hand `uv tool upgrade` / `pipx upgrade` to the human; a `!` shell inside Pi is sandboxed too |

At start, the sandbox sets `diff.ignoreSubmodules = all` and `status.submoduleSummary = false` in the repo's git config (an info notice shows old and new values), so `git status` never enters a nested repo a session staged as a gitlink. It also exports `GRAPHIFY_SKIP_HOOK=1`: the graphify post-commit/post-checkout/post-merge hooks skip in the sandbox, where their `~/.cache` log write is denied. After a branch switch or merge in the sandbox, run `graphify update .` yourself; the hooks still rebuild in a normal terminal.

`/sandbox` prints the profile path, the sockets, the project access, whether `pi-local.json` is loaded with its extra paths, and the `Git guards:` line (agent socket, write allowlist: `<n> repos`, `missing` or `invalid`).

Still open: a git repo a session builds outside the repo tree (under `$TMPDIR` or `/tmp`) can carry a planted config. Review agent-written files (git config, hooks, `package.json`, `.husky/`) before running tools on them outside Pi. Before running git yourself in a run worktree, run `npx --no-install tsx scripts/git-pointer-check.ts <main checkout>` (in this repo) and expect `ok`; `--no-install` uses the repo's own `tsx` and fails if dependencies are missing, instead of fetching one from the registry. Do not use `isolation: worktree` for subagents in this repo: its unsandboxed `git add -A` enters a nested repo a session planted.

## Launcher rule

Start another Pi only through a launcher that sets a worker marker (`WB_WORKER=1` or `CMUX_PI_HOOKS_DISABLED=1` as the `cmux-orchestration` boot command does). A hand-started Pi is a lead, and whoever started it is responsible for what it grants itself.

## Unsandboxed one-shot

- Orchestrator in cmux: follow `$cmux-orchestration` → "Unsandboxed one-shot".
- cmux worker or subagent: stop. Last line `NEEDS_UNSANDBOXED: <command> — <reason>`, or `NEEDS_HUMAN: <what> — <reason>` when the human must act in person (docker on the server, nono repair).
- Not in cmux: give the human the exact command for a normal terminal, then wait.

## Never

- Retry a blocked command, or re-run it through another interpreter, `eval`, a script file, or a different path.
- Edit `~/.config/nono/pi-local.json`, `~/.pi/agent/nono/`, or the sandbox extension files to get past a block.
- Type commands into a bare cmux shell; only a pi run started with `--no-sandbox` runs unsandboxed work.
- Pass `--no-sandbox` where the sandbox extension is not loaded (`$SANDBOX_RUNTIME` empty outside any `--no-sandbox` session): pi rejects the unknown flag there.
