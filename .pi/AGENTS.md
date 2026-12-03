# AGENTS.md — .pi (project-local PI config)

Local work contract for `.pi/`. Parent contracts above still bind; this file controls local details.

## Purpose

The project-local PI config tree — the source of truth for the global PI runtime (`~/.pi/agent`). Holds settings, skills, agent role definitions, quality-gate extensions, and docs. Kept in bidirectional sync by `scripts/sync-pi-config.ts`.

## Ownership

- `.pi/settings.json` — local PI settings (default model, enabled models, packages, extensions, theme).
- `.pi/SYSTEM.md` — durable agent rules (single origin; referenced by root `AGENTS.md`). Copied to `~/.claude/CLAUDE.md` on sync.
- `.pi/agents/` — subagent role definitions (`generic-readonly`, `generic-worker`, `copywriter`) for `@tintinweb/pi-subagents`. `copywriter` runs isolated because it writes German customer copy and must not load the engineering rules; its voice rules and Voice Gate live in `.pi/agents/copywriter/`.
- `.pi/skills/` — project-local skills (`create-spec`, `code-review`, `graphify`, `obsidian-search`, `eli5`, …).
- `.pi/extensions/` — quality-gate + boundary-guard extensions (see child).
- `.pi/security/` — the shared security policy (`policy.ts`), its pure evaluator (`guard-core.ts`), the Claude hook and git pre-commit CLI (`guard-cli.ts`), the docker/gh/ssh command allow-list checkers (`docker-policy.ts`, `gh-policy.ts`, `ssh-policy.ts` plus their `-guard-cli.ts` entry points, called by the `.pi/bin/*-guard` shims), the human-owned push allowlist (`git-write-allowlist.ts`), the read-only install check (`check-install.ts`), the global git hook dispatcher (`git-hooks/`), and the global git ignore file. Synced to `~/.pi/agent/security/`; see `docs/reference/gates-and-guards.md`.
- `.pi/local-packages/` — local extensions loaded as `packages` entries in `settings.json`, for ones that must run before npm packages (`pii-redaction.ts`, before noheadroom).
- `.pi/headroom/settings.json` — noheadroom extension config (`autoStart: false`, so the extension never spawns a native proxy over the Docker one). Synced to `~/.pi/agent/headroom/`; a global-only copy is deleted by the push.
- `.pi/mcp.json` — config for Pi's built-in MCP (merge-synced to `~/.pi/agent/mcp.json`, never overwritten; manage with `pi mcp add/list` and `/mcp`). `.pi/models.json` — model config (never synced; holds API keys).
- `.pi/docs/` — agent docs: the debug-extension guide and the delegated-brief template that `.pi/SYSTEM.md` "Delegated brief mode" points to.

## Local Contracts

- This tree mirrors the global runtime. Personal/machine data (`auth.json`, `sessions/`, `npm/`, `models-store.json`, `trust.json`, `mcp-cache.json`, `pi-cache-optimizer-stats.json`) is excluded from sync — never commit or sync these.
- This file (`.pi/AGENTS.md`) itself is excluded from sync — it is a project-local navigation doc. Nested `AGENTS.md` files (e.g. `.pi/extensions/AGENTS.md`) still sync.
- `skills/` and `agents/` are content, not code. Editing them changes agent behavior on the next session start.
- `.pi/SYSTEM.md` is the single origin of durable rules; do not fork rules into other files.
- `mcp.json` is merge-synced (`mcpServers`), not overwritten — preserve the contract in `scripts/sync-pi-config.md`.

## Work Guidance

- To change agent behavior, edit the relevant skill/agent/extension here, then propagate to the global runtime with `npm run pi:sync-global`.
- New skills follow the `SKILL.md` + `references/` + `templates/` layout — mirror an existing skill as the reference.

## Verification

- `npm run smoke` — extension/resource discovery smoke check (validates `.pi/` wiring).
- `npm test` — `test/sync-pi-config.test.ts` covers the sync contract for this tree.

## Child DOX Index

- [.pi/extensions/AGENTS.md](extensions/AGENTS.md) — quality-gate + boundary-guard extensions
