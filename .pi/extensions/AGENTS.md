# AGENTS.md — .pi/extensions

Local work contract for `.pi/extensions/`. Parent contracts above still bind; this file controls local details.

## Purpose

PI extensions for quality and safety at the tool layer: session-end quality warnings, read/write path-boundary guards, model whitelist, subagent delegation policy, and subagent rules injection. Fail-safe: when in doubt, block.

## Ownership

- `gates.ts` — session-end quality gates: after a run, warn the human when changes are undisclosed or success is claimed without verification. Never blocks completion.
- `read-boundary-guard.ts` — ask before read/write/edit/grep/find/ls outside the working directory. No project file can widen it (a `.pi/trust.json` is ignored: the agent could write it). The prompt offers Yes once, this file for the session, everything under the folder for the session (never for a folder containing `$HOME`), or No. Grants live in memory and clear on `session_start`; the subagent prompt-forwarding patch in `.pi/patches/@tintinweb/pi-subagents/` must accept the same option list.
- `write-boundary-guard.ts` — block writes outside allowed boundaries (spec-scope aware; system temp folders (`/tmp`, `/var/tmp`, `$TMPDIR`) always exempt).
- `security-guard.ts` — PI adapter for the shared security policy in `.pi/security/`: blocks `.env`/credential paths, dangerous shell commands, protected and force pushes, hook bypasses, and secrets in prompts. Loads the core by dynamic import so a load failure blocks instead of skipping the extension. See `docs/reference/gates-and-guards.md`.
- `sandbox-bash.ts` — replaces the built-in `bash` tool and user `!` commands with one that runs each command inside `nono` (>= 0.82.0): the profile `.pi/nono/pi-bash.json` (synced to `~/.pi/agent/nono/`) plus a per-session render from `lib/sandbox-bash.ts` and optional human-owned `~/.config/nono/pi-local.json` (grants only). Docker goes through `bin/docker-guard` (`security/docker-policy.ts`). Fail-closed: a missing/old `nono`, failed probe, invalid profile or `pi-local.json`, or (Linux) a plain `.env*` in the start folder blocks bash; cwd `/`, `$HOME`, `~/.pi`, `~/Library`, `~/.config` gives `no project access`. `--no-sandbox` opts out per session; `--sandbox-grant` is ignored (srt-only); `/sandbox` shows the profile, sockets, `pi-local.json` and the lead grants. It also registers `sandbox_grant` (the only place it is registered): a lead (bots included) adds a read or write, bash-only path to its own session profile with no owner prompt, proven by positive lead evidence, probed first, re-checked by real path before each command; macOS write is one checkout under `~/Projects`/`~/orca/workspaces` with `.git`/`.pi`/`.claude` write-denied; Linux is `~/server` only, re-scanned for plain `.env*` and `.git` before every command, write ends after 60 minutes; workers and subagents get `NEEDS_LEAD`. Synced globally (`PROJECT_ONLY_EXTENSION_FILES` in `scripts/sync-pi-config.ts` is empty). Agent playbook: the `sandboxed-bash` skill.
- `sandbox-failsafe.ts` — blocks `bash` tool calls and user `!` commands unless `sandbox-bash.ts` answers a ping on the session event bus at call time. Covers a failed load of `sandbox-bash.ts` on `/reload` and in subagent sessions (Pi skips the broken extension and keeps the built-in bash; only startup exits). Imports nothing from `lib/` or `security/`, so the failure it guards against cannot take it down.
- `tool-guards.ts` — blocks a tool call that keeps returning the same result (3rd identical call blocked, 4th aborts the run), and a `cmux send`/`send-key` whose `--surface`/`--workspace` is not a literal ref, `$CMUX_*`, or `${VAR:?}`. Logic in `lib/tool-guards.ts`.
- `degenerate-output.ts` — `iqRouter` only: replaces an unreadable final reply (leaked template marker, or no text) with a notice, keeps the original in a hidden entry, and retries once per run. Logic in `lib/degenerate-output.ts`.
- `model-whitelist.ts` — restrict which models may be selected.
- `subagent-delegation-policy.ts` — parse explicit delegation requests and route to the right subagent. In an interactive cmux session (`isInsideCmux()`: `CMUX_SURFACE_ID` plus a live `CMUX_SOCKET_PATH`) it adds a soft rule steering watch-worthy work to cmux pane workers and leaves spawn phrasing as plain text; no hard block.
- `subagent-rules-injection.ts` — inject `.pi/SYSTEM.md` into a subagent whose system prompt lacks it.
- `tools.ts` — `/tools` command to enable/disable tools interactively.
- `context-analyzer.ts` — `/context` command: context-usage overview + breakdown (system prompt, messages by role, tools by source) with scrollable skills/tools/files lists. Local re-implementation of the audited `pi-context-analyzer@0.1.1` (pure logic in `lib/context-analyzer.ts`; TUI + registration here).
- `lower-priority.ts` — at `session_start` sets this process to nice 10 (`os.setPriority(0, 10)`) so child processes (LSP servers, test runners, shells) inherit it; never raises priority, swallows errors, `PI_NICE=0` disables. Plain nice, not `taskpolicy -b` (efficiency-core pinning makes agents very slow).
- `notify.ts` — desktop notification on `agent_end` via OSC 777 (terminal-native, no dependencies). TUI-mode guard keeps subagent sessions silent. Local rebuild of the audited `mitsuhiko/agent-stuff` `notify.ts`.
- `cmux-status.ts` — cmux sidebar pills via the `cmux` CLI through `pi.exec` (serial queue, fire-and-forget, silent no-op outside cmux). Per-pane state pill `pi-<CMUX_SURFACE_ID>`: "idle" on `session_start` and `agent_end`, "working" on `agent_start` and `ui_prompt_end`, red "needs input" on `ui_prompt_start` while the agent runs (plus `trigger-flash` and `notify`). Workspace pill `pi-tabs` lists the tab names from `cmux tree`: sent on `session_start` and `set_pane_title` when changed, re-sent on every `agent_end` because a sibling session's shutdown clears it. Both pills cleared on `session_shutdown`. TUI-mode guard keeps subagent sessions silent. Stale pills after a crash: `cmux clear-status pi-<surface-id>` / `cmux clear-status pi-tabs`. Sidebar config: `docs/reference/cmux-sidebar.md`.
- `hindsight-repo.ts` — per-repo memory opt-in: loads the official Hindsight runtime from `~/.hindsight/coding-agents` only when `piSettings.json` at the git root says `"useMemory": true`; sets a per-path bank id; per-turn memory and tools run only in trusted interactive sessions. Fail-closed on a missing or invalid file; fail-open on a missing runtime. See `docs/reference/hindsight.md`.
- `hindsight-personal.ts` — personal memory bank: the `personal_remember` tool (confirm dialog per write) and a once-per-session `user_profile` prompt section from the local Hindsight server. Interactive, trusted, not private: off in subagents and print runs, in projects the user refused to trust (a missing trust check counts as untrusted), and in `--private` sessions. Fail-open: an unreachable server changes nothing.
- `claude-usage.ts` — footer segment with the Claude plan's 5h/7d utilization, read from the `anthropic-ratelimit-unified-*` headers on `after_provider_response` (native `anthropic` subscription OAuth sends them directly; the `claude-bridge` provider forwards the same names; utilization is a 0..1 fraction, resets are epoch seconds; events arrive only when a window changes, and an event may carry one window, so the last value per window is kept until its reset time passes). The footer is restored from the agent-usage-bar snapshot at session start (expired windows dropped) and only cleared when the selected provider is neither `anthropic` nor `claude-bridge`. Every session mode writes the same numbers to the snapshot (`$AGENT_USAGE_BAR_SNAPSHOT`, else `${CLAUDE_CONFIG_DIR:-~/.claude}/usage-bar/usage.json`, schema 1, `0600` in a `0700` dir; write errors are swallowed). Only the TUI session draws the footer.
- `zai-usage.ts` — footer segment (`zai-usage` key) with the GLM Coding Plan's 5h/7d credit utilization, and the writer of the agent-usage-bar app's `zai.json` (same directory rule as `usage.json`, schema 1, `0600` in a `0700` dir; percentages, credits, resets, and the plan level only — never a key). Fetches `GET {origin}/api/monitor/usage/quota/limit` (z.ai's console quota API, the one their official plugin reads) on `session_start` and after each z.ai response — fire-and-forget, at most one attempt per 120 s, gated on the last attempt (not the last success) plus the shared snapshot's age so panes pace each other; one shared abort deadline covers the whole refresh. Auth comes from `ctx.modelRegistry.getProviderAuth` (resolves `$ENV`/`!command`/auth.json/models.json keys; never a raw models.json read) and is sent exactly like z.ai's own script: raw in the `Authorization` header. Team seats: when the personal lookup answers an HTTP-200 business failure (`success:false` — the key has no personal plan), the seat is discovered via `GET {origin}/api/biz/customer/getCustomerInfo` (the single active `projectType: 2` project) and the quota is re-read from `…/quota/limit?type=2` with `bigmodel-organization`/`bigmodel-project` headers; the seat is remembered in memory until a lookup with it fails, and ambiguous or empty accounts keep the original failure silently. Percent is computed from `currentValue/usage` because the body's `percentage` field is rounded. The footer restores at session start (expired windows dropped) only on z.ai models and clears when the selected provider is not z.ai. Pure logic lives in `lib/zai-usage.ts`.
- `cache-clock.ts` — footer countdown (`cache-clock` key) to prompt-cache expiry, counted from the last assistant response; TTL per provider (z.ai — provider `zai`/`zai-coding-cn` or a base-URL host on `api.z.ai`/`bigmodel.cn` — 15 min, measured 5–30, checked before the Anthropic rule; `claude-bridge` 60 min; Anthropic 60 with `PI_CACHE_RETENTION=long` else 5; unknown 5). Auto-compacts an idle session once at minute 58 on a known 60-minute cache (never for z.ai). Mirrors to a cmux sidebar pill when `CMUX_WORKSPACE_ID` is set. Pure logic lives in `lib/cache-clock.ts`; the z.ai matcher in `lib/zai-usage.ts`. TUI-mode guard; the 15 s timer stops on `session_shutdown`.
- `package-patches.ts` — at TUI session start, auto-applies clean patches from `<agentDir>/patches/<pkg>/*.patch` to `<agentDir>/npm/node_modules/<pkg>` and notifies "restart Pi". A conflict, or an installed version differing from the patch's `Reviewed-Version`, shows the user a warning pointing at the `package-patches` skill; it never enters the message history. Never throws. Logic in `lib/package-patches.ts`.
- `debug.ts` — debugging extension.
- `lib/pii-redaction.ts` — pure tag/restore logic for the `pii-redaction` package (`.pi/local-packages/`), which loads via `packages` so it runs before noheadroom. See `docs/reference/pii-redaction.md`.
- `lib/` — shared helpers (`extension-helpers`, `gate-checks`, `spec-scope`, `context-analyzer` core).

## Local Contracts

- Fail-Safe Defaults: a guard must fail to the most restrictive state. Uncertain → block, never allow.
- Guards hook tool-call events (`ToolCallEvent` / `ToolResultEvent`) and message-end; keep handlers idempotent and side-effect-free beyond the guard decision.
- Keep per-session state inside the extension factory: Pi loads a fresh extension instance for every
  session. State on `globalThis`, at module scope, or on disk survives a session switch; reset it on
  `session_start` or say in a comment why it is shared. Use `agent_settled`, not `agent_end`, as the
  end-of-run signal (`agent_end` can be followed by a retry).
- Do not bypass a guard in code or tests. The guards are the contract — they are pinned by `test/gates.test.ts`, `test/read-boundary-guard.test.ts`, `test/write-boundary-guard.test.ts`, `test/spec-scope.test.ts`, `test/subagent-delegation-policy.test.ts`, `test/security-guard.test.ts`, `test/security-parity.test.ts`, `test/sandbox-bash.test.ts`, `test/sandbox-bash.integration.test.ts`, `test/tool-guards.test.ts`, `test/degenerate-output.test.ts`.
- Security rules live only in `.pi/security/policy.ts`. `security-guard.ts` maps events and holds no rule logic.
- Shared logic lives in `lib/`; do not duplicate path/trust/gate helpers across extension files.
- `resolveInputPath` must normalize a path the way pi's file tools do (leading `@`, `file://`), or a guard checks a different path than the tool opens.
- Accepted risk (2026-11-04, owner decision): a dangling symlink (target does not exist yet) is not followed by `resolvePathWithRealAncestor`, so a write through it can land outside the working directory, a session grant, or the read-only `~/.pi`. It needs a deliberate two-step setup (`ln -s` in bash, then a file-tool write), so it is not re-reported in reviews. Fix if the threat model changes: `lstat` + `readlink` on a failed `realpath`, else block.

## Work Guidance

- Canonical style references: `lib/gate-checks.ts` and `lib/spec-scope.ts` for the check/parse patterns.
- Use `createFakePi` from `test/helpers/fake-pi.ts` when adding extension tests.
- Model whitelist + delegation policy register via `Symbol.for` keys to stay idempotent — keep the dedup guards.

## Reference

- [docs/reference/gates-and-guards.md](../../docs/reference/gates-and-guards.md) — how each gate and guard decides.

## Verification

- `npm test` — per-guard suites (gates, read/write-boundary-guard, spec-scope, subagent-delegation-policy, context-analyzer).
- `npm run smoke` — confirms extensions load without errors.

## Child DOX Index

- None.
