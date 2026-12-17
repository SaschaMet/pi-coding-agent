# `pi` / terminal startup performance

## Current weights (npm run weigh)

Baseline of 2026-12-16 (base commit 48165a1):

| Weight | Value | How it was taken |
| --- | --- | --- |
| Fixed context | 44.4k tokens | registered tools, research model, `/context` in a fresh `pi --no-session` TUI before the first message |
| Settled startup (median) | 3.70 s | median of settled starts |
| Guard code | 34,396 lines | `*.ts` directly in `.pi/extensions`, `.pi/extensions/lib`, `.pi/security` |
| Tests | 62,438 lines | `*.ts` directly in `test/` |

### How to measure

- Run `npm run weigh` in a normal terminal. Pi cannot start inside the nono sandbox.
- Context: a print-mode run loads the script as an extension and calls its `weigh-dump` command. It writes the live prompt and tool list to a temp file. No model request is made.
- Startup: 5 starts in a pseudo-terminal from `/usr/bin/script`, with a `sleep` pipe as its stdin (macOS `script` refuses a socket as stdin, and stdin from `/dev/null` sends ctrl+d, which quits Pi). A failed start prints the child's last output line. A start is settled at its last output before 1 s of silence. Each start has a time limit. After the kill, the script keeps reading output until the streams close, because a killed Pi can block in exit until its output is drained.
- Lines: newlines (as `wc -l`) of the `*.ts` files directly in the guard folders and directly in `test/`; subfolders are not counted.
- Registered vs sent: registered is every tool Pi knows. Sent is the active tool list of Pi. A provider bridge may still drop tools after that.
- Exit code is non-zero when a start fails or the context cannot be read.
- Token numbers are chars/4 estimates, as in `/context`.
- The script only measures. It writes nothing outside the temp dir and stdout.

## Packages imported twice

Pi 1.10.0 loads user-scope packages (`~/.pi/agent/settings.json` → `~/.pi/agent/npm/node_modules`) in a pass before project trust is known (`loadProjectTrustExtensions` in `dist/core/resource-loader.js:383-387`), then loads the final set, where a project entry replaces the user entry of the same identity (`dedupePackages` in `dist/core/package-manager.js:1557`). A package named in both lists is therefore imported from both roots.

Measured cost: project-side imports summed about 1.0 s in one `PI_TIMING=1` run — `@tintinweb/pi-subagents` 446 ms, `pi-lens` 161, `pi-claude-bridge` 150, `pi-spark` 84, `pi-zentui` 49, the rest under 30 each. `npm run weigh` settled median was 3.81 s and 3.91 s before the fix.

Fix: `.pi/settings.json` tracks the list under `globalPackages`, a key Pi ignores, and the sync writes it into the global `packages` key. The rule: never add a `packages` key to `.pi/settings.json` that repeats global entries.

The worktree hook did not show in rows above 10 ms, so it stays awaited.

## Investigation notes (2026-07-22)

> **Dated snapshot (2026-07-22).** The numbers in this section and below were measured on that date. They are notes, not current measurements — the stack has grown since (e.g. the extension count in the table below). Re-measure with `PI_TIMING=1` before acting on any figure here.

Findings and changes from a session investigating slow terminal and `pi` startup.
Kept here (rather than upstream) at the user's request, even though the two
biggest costs live outside this repo — see "Where the costs actually are" below.

## Changes already applied (outside this repo, in `~/.zshrc`)

1. **Duplicate `compinit`**: nvm's `bash_completion.d/nvm` script was sourced
   *before* `oh-my-zsh.sh`, so its own `command -v compinit` guard didn't see
   compinit defined yet and ran a full extra completion-dump rebuild on every
   shell start. Fix: source nvm after `oh-my-zsh.sh`. Measured `compinit`
   engine time: 688ms → ~20ms (`zprof`).
2. **`nvm alias default` pointed at the floating `"node"` meta-alias**, which
   requires enumerating all installed versions to resolve. Pinned it to a
   concrete version instead (`nvm alias default 24.18.0`). Cost of
   `nvm use default`: 3.5s → ~0.3-0.5s.
   - Global npm packages (`pi`, etc.) don't carry over
     between nvm-managed node versions. After pinning to a new version, they
     had to be copied over with `nvm reinstall-packages <old-version>`.
3. **The lazy nvm loader (`_nvm_ensure_default`) still called the full
   `nvm use --silent default`** even though `default` is now a concrete
   pinned version — i.e. we already know the target path. Replaced it with a
   direct `PATH`/`NVM_BIN` prepend from `$NVM_DIR/alias/default`, falling
   back to real `nvm use` only if that path doesn't exist. Cost of the first
   `pi`/`node`/`npm`/`npx` call per shell: ~0.3s → near-zero.

Net effect on `pi`'s first-call-per-shell cost: ~1.2s → ~0.54s.

## Where the remaining costs actually are

`pi --version` (no extensions loaded — confirmed via `PI_TIMING=1`, see
below) still costs **~0.5s**, entirely inside the globally-installed
`@earendil-works/pi-coding-agent` package (upstream: github.com/earendil-works/pi).
Its `main.js` statically imports the entire application (`InteractiveMode`,
`builtInExtensions`, the full agent-session-runtime, RPC mode, etc.) before
checking whether the invocation even needs any of that. This is not fixable
from this repo — it needs a fast-path in upstream `main.js`/`cli.js` that
checks `--version`/`--help` before the heavy imports, or converts them to
dynamic `import()`.

**Update (2026-07-28):** this repo's own dependency was bumped from the
deprecated `@mariozechner/pi-coding-agent@^0.65.0` lineage to
`@earendil-works/pi-coding-agent@^0.82.1`, so it's no longer behind
the globally-installed CLI — the 16-version gap described below is closed.
The `--version`/`--help` fast-path issue itself is still unresolved upstream
as of that version; it wasn't in scope for the dependency migration.

<details>
<summary>Original note (now historical) on the version gap</summary>

This repo's own dependency (`@mariozechner/pi-coding-agent@^0.65.0` in
`package.json`) is 16 minor versions behind the globally-installed CLI
(`0.81.1`). Skimmed the changelog between those versions for anything
touching this: nothing indicates the `--version`/`--help` fast-path issue has
been fixed (there's a "Fixed CLI help and version output" entry around
0.79.x, but it's about output formatting, not import ordering). Bumping the
dependency is likely still worthwhile for the other accumulated startup/perf
fixes in that changelog (e.g. lazy provider-SDK loading, session read-twice
fix, moving model-catalog refresh out of startup) — but is a 16-version jump
with its own compatibility risk, so it's not applied here automatically.

</details>

**The bigger, actually-actionable cost is extension loading**, and it *is*
configured in files this repo/user controls. `pi` has a built-in startup
profiler — run with `PI_TIMING=1` prefixed to any real (non `--version`)
invocation, e.g.:

```
PI_TIMING=1 pi -p "say ok" --no-tools
```

Measured breakdown for this project, one real invocation:

| Extension | Import cost | Configured in |
|---|---|---|
| `@tintinweb/pi-subagents` | 128ms | global + `.pi/settings.json` (project) |
| `pi-lens` | 105ms | global |
| `@juicesharp/rpiv-todo` | 80ms | global |
| `@juicesharp/rpiv-ask-user-question` | 59ms | global |
| `pi-spark` | 59ms | global |
| `@raquezha/noheadroom` | 13ms | global + project |
| `pi-cache-optimizer` | 4ms | global |
| this project's local `.pi/extensions/*.ts` (4 files then; **29 now**) | ~17ms combined | project |
| **Total** | **~795ms** | |

This dwarfs everything else above and is paid on *every* real `pi` session,
interactive or not. None of it shows up in a plain `pi --version` check,
which is why it wasn't caught by the earlier CPU-profile-based investigation.

## Recommended next step (not applied — needs a judgment call)

Review `~/.pi/agent/settings.json`'s `packages` array against what's actually
used day to day (e.g. `@tintinweb/pi-subagents` is load-bearing for
the `Agent` tool and subagent delegation; others may not be). Disable unused ones via
`pi config -l` or by trimming the array directly. This isn't something to
apply blindly — each entry provides real functionality and only the user can
judge which are worth ~60-160ms of startup cost per session.

Note: the `pi-mcp-adapter` row was removed when MCP moved to Pi's built-in support. Built-in MCP starts enabled servers eagerly at session start instead of lazily. Re-measure pending: no new numbers yet.
