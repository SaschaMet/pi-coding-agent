# Server procedures (nono sandbox)

Human steps for the production server (`Ionos`, Linux). Pi's bash runs inside nono there too, so every step below runs in a normal terminal over SSH, never inside a Pi session (an agent cannot run them: no SSH agent socket, no `sudo`, and nono sessions do not nest). Background: [gates-and-guards.md](gates-and-guards.md) → "Sandboxed bash".

Terms:

- **nono**: the command-line sandbox that wraps each bash call (Landlock on Linux, Seatbelt on macOS).
- **Landlock**: the Linux kernel feature nono uses. It only allows; it cannot deny one file inside a folder it allows. That is why dot-env files leave the project folders (see "Relocate dot-env files").
- **Pairing**: the nono version and the repo must fit each other. The extension needs `nono` ≥ 0.82.0 (`NONO_MIN_VERSION` in `.pi/extensions/lib/sandbox-bash.ts`). An older or missing nono blocks bash (`bash blocked: nono unavailable (<reason>)`).

## 1. Install and pair nono

1. Download the `.deb` for the pinned version from `https://github.com/nolabs-ai/nono/releases`. Install it with `sudo dpkg -i <file>.deb`.
2. Check: `nono --version` prints `0.82.0` or newer, and `command -v nono` is outside every folder Pi can write (the extension refuses a `nono` found inside a writable folder).
3. Pull this repo, then sync the Pi config (step 3 below), so `~/.pi/agent/nono/pi-bash.json`, `~/.pi/agent/bin/docker-guard` and the extension match the checkout.
4. Run the probe from the repo: `bash scripts/nono-probe.sh`. Expected: no `FAIL` line, last line `SUMMARY 0 failed`, exit 0. `INFO` lines about dot-env files inside allowed folders are the Landlock limit, not a failure.
5. Optional speed check: `bash scripts/nono-probe.sh --time`. The limit is 500 ms median start-up (measured 242 ms on `Ionos`).
6. Docker check: `bash scripts/nono-probe.sh --docker` (needs the daemon). Server rule: only `compose up -d/down/ps/logs/pull/restart/build` in the project and `ps`/`logs` pass; `exec`, `run`, `cp` and `--env-file` end with `NEEDS_HUMAN: … human-only on the server`.

If a step fails, bash stays blocked in Pi and the message names the reason. Do not set `--no-sandbox` as a workaround on the server.

## 2. Update nono

1. Read the release notes of the new version. Look for profile-format and command-policy changes.
2. Install the new `.deb` the same way as in "Install". Do not edit the profile to fit a new version before the probe has run.
3. Run `nono --version`, then `bash scripts/nono-probe.sh` and `bash scripts/nono-probe.sh --docker`. Expected: `SUMMARY 0 failed`, exit 0.
4. If the probe fails, reinstall the previous `.deb` and report the failing `FAIL` lines. Raise `NONO_MIN_VERSION` only in a repo change after the same probe passed on the Mac and the server.
5. Start a new Pi session. Sessions that were open keep using the old binary until restart.

## 3. Sync the Pi config (human step)

Sync writes `~/.pi/agent`, which a sandboxed bash cannot. Run it in a normal terminal.

1. `cd ~/server/pi-coding-agent && git pull`
2. `npm run pi:sync-global -- --dry-run`. It writes nothing. Read the `Would update` and `Would delete` lists. The nono rollout adds `extensions/sandbox-bash.ts`, `extensions/lib/sandbox-bash.ts`, `nono/`, `bin/docker-guard` and `security/` files.
3. If the `Would delete` list is empty or expected, run `npm run pi:sync-global`. A push with pending deletes stops until you rerun it with `--allow-delete`.
4. Start Pi in a project and run `/sandbox`: expect the profile path, the cmux socket, `pi-local.json: not present` (or loaded, if you made one) and no `no project access`.
5. Smoke check: `npm run smoke`. Drift against `~/.pi/agent` before the sync is expected; after it, none.

## 4. AppArmor

- nono needs no AppArmor profile: it uses Landlock, not user namespaces. The step 2 probe passed on `Ionos` without one (unverified for other Ubuntu releases or kernels below 5.13; Landlock needs 5.13+).
- The only AppArmor file tied to the old sandbox is `/etc/apparmor.d/bwrap`, which let srt's bubblewrap create user namespaces on Ubuntu 24.04. Keep it until the srt removal (step 7 of the nono spec) has run on both machines. Then remove it only if nothing else uses bwrap: `grep -rl bwrap /etc/apparmor.d/` lists other users; after removal run `sudo systemctl reload apparmor`.
- If a nono call fails with a permission error that `nono why --self --path <p> --op read` does not explain, check `sudo dmesg | grep -i apparmor` for a denial before changing the profile.

## 5. Relocate dot-env files

Why: on Linux, Landlock cannot hide `<project>/.env` inside the project folder the agent may read. The real file must live outside every project; Docker follows a symlink, the agent's bash cannot read the target.

1. Dry run (lists what would move, paths only, never contents): `bash scripts/server-env-relocate.sh --root ~/server`
2. Apply: `bash scripts/server-env-relocate.sh --root ~/server --apply`. Each `<project>/.env*` (template suffixes `.example`, `.sample`, `.template`, `.dist`, `.defaults`, `.vault` stay) moves to `~/.secrets/env/<project>/<name>` with mode `0600` in a `0700` folder and a symlink stays behind.
3. Audit: `bash scripts/nono-probe.sh --audit-env ~/server`. Expected: lists no regular `.env*` file, exit 0.
4. Check one project still starts: `docker compose config --services` in it exits 0.
5. Undo: `bash scripts/server-env-relocate.sh --root ~/server --undo`.

A plain dot-env file in a Pi start folder on Linux blocks bash with `bash blocked: nono unavailable (NEEDS_HUMAN: plain .env files …)` and names this script. A root-owned secrets file (for example traefik's) cannot be moved without `sudo`; handle it by hand and keep it out of agent-readable folders.

## 6. Review agent-written files before you run them

An agent can write files that run with your rights the next time you start a tool outside Pi: git config, git hooks, `package.json` scripts, `.husky/`, `Makefile`, shell rc files, compose files. The sandbox does not detect planted ones; this rule is the control (accepted risk, grill Q13).

Rule: **review agent-written files before running them outside Pi.**

1. Before `git`, `npm install/test`, `docker compose` or any hook-driven tool in an agent-edited folder, read the diff: `git diff` and `git status`, plus `git config --local -l` and `ls .git/hooks` for hooks.
2. Look first at `package.json` `scripts`, `postinstall`, `.husky/*`, `.git/hooks/*`, `.git/config` (`core.hooksPath`, `core.fsmonitor`, aliases), compose files (binds, `privileged`, `command`).
3. If anything looks wrong, stop and report it. Do not run the tool.
4. For a worktree an agent used, run `npx tsx scripts/git-pointer-check.ts <main checkout>` first and expect `ok`.

## 7. Extra per-machine paths

`~/.config/nono/pi-local.json` is the one per-machine file. You create and edit it; an agent never does. It holds grants only (extra `read` or `allow` paths). A `deny` removal, a command policy or invalid JSON blocks bash. `/sandbox` shows whether it is loaded and lists its extra paths.

## Rollout status (2026-11-30)

- Mac and server synced. The nono sandbox, the Orca runtime access (PRs #11 and #12) and lead grants with write and Linux support (PRs #14–#16) are live on both.
- AC12 verified: Orca terminal, Orca chat and the Ionos Lead bot show `SANDBOX_RUNTIME=1`; `orca` works for leads and answers `runtime_access_denied` for dispatch workers.
- Open: AC14 (server, overnight): one `wb spawn` worker runs the unattended task. Expect its report file and signal the next morning.

## 8. Checks on the server

- Over `ssh Ionos '<cmd>'` the shell lacks Orca's CLI on `PATH`. Prefix server checks with `export PATH="$HOME/.config/orca/cli/bin:$HOME/.local/bin:$PATH";`. Otherwise nono skips the `orca` command policy and `orca` reports `command not found`.
- Session profile without a session: `npx tsx` a script that calls `buildSessionProfile(base, { access: "readwrite", platform: "linux", sockets: [], extraAllow: [], gitRules: [], orca: orcaRuntimeAccess({ ...process.env, ORCA_TERMINAL_HANDLE: "term_x", TERM_PROGRAM: "Orca" }, cwd, home) })` from `.pi/extensions/lib/sandbox-bash.ts`. Then `nono profile validate <file>` and `nono -s run --profile <file> --allow-cwd -- /bin/bash -c '<cmd>'`.
- A live lead check needs a UI, because `sandbox_grant` refuses print mode (`NEEDS_LEAD: no interactive UI`) and the Ionos runtime cannot open Pi as an Orca chat. From an unsandboxed Mac shell, run `orca agent launch --environment Ionos --worktree path:/home/adminuser/server/pi-coding-agent --agent pi --surface terminal --model <model> --prompt "<task>"`. Have the task write its report to `/tmp` and read it with `ssh Ionos cat`.
- A Pi started inside `~/server/pi-coding-agent` loads that checkout's own `.pi/extensions` copy. A worker started there is sandboxed even when `~/.pi/agent` has no sandbox extension.
- Rollback of the sandbox extension: move `~/.pi/agent/extensions/sandbox-bash.ts` and `lib/sandbox-bash.ts` into `~/pi-agent-backups/`. New sessions then run unsandboxed. Do not sync until the fix lands, or the sync copies them back.
