# Architecture — pi-coding-agent

Structural overview of the system. Read before any change to understand component boundaries and dependencies.

## Tech Stack

- **Language(s):** TypeScript (ES2022)
- **Framework(s):** `@earendil-works/pi-*` packages (PI coding agent ecosystem)
- **Package Manager:** npm
- **Build Tool:** tsx (runtime execution), tsc (type checking)
- **Test Framework:** Vitest with v8 coverage provider
- **Runtime:** Node.js >=22.19.0

## Component Map

| Component | Location | Responsibility |
| --- | --- | --- |
| Application Entry | `src/main.ts` | PI runtime bootstrap: session creation, service wiring, extension binding, interactive mode launch |
| Session Events | `src/session-established-event.ts` | Type augmentation for `session_established` events (new/resume) emitted by the extension runner |
| PI Configuration | `.pi/` | Project-local PI settings, skills, agents, extensions, and documentation |
| Subagent Roles | `.pi/agents/` | Role definitions for `@tintinweb/pi-subagents` (generic-readonly, generic-worker, research, review, implementation, adversarial, clarify); `role-prompts/` holds role prompt files (`systemPrompt`), which the agent loader skips |
| Prompt Templates | `.pi/prompts/` | Pi prompt templates, one `/` command per file (`/clarify`); synced to `~/.pi/agent/prompts/` |
| Skills | `.pi/skills/` | Project-local agent skills, auto-listed each session (`create-spec`, `code-review`, `graphify`, `tdd`, `sandboxed-bash`, …) |
| Skill Library | `.pi/skill-library/` | On-demand skills, not auto-discovered; loaded by name via the `use-skill-library` skill (`init-project`, `add-coding-standard`, `diagram-design`, …) |
| Skill Audit Ledger | `.pi/skill-audit/ledger.json` | Per-skill whole-folder hash, verdict, and optional auditor-assigned risk tier (L0–L3); the audit gate blocks every skill without a matching entry |
| Model Roles | `.pi/model-roles.json` | Which model, thinking levels and alternatives each agent role may use, with a one-line description per role; a role may also name its own prompt file (`systemPrompt`) whose agents run with that prompt alone; resolved by `.pi/bin/model-role`; merged per role with the user's `~/.config/pi/model-roles.local.json` (local wins), with linked overlays' roles between the two |
| Personal overlays | `.pi/extensions/overlay.ts`, `.pi/extensions/lib/overlay.ts` | A private pi package holding the skills, agents and docs only one user has, loaded in place. A link is read from `packages` in `~/.pi/agent/settings.json` (global, `pi install`) or from `projects.<path>.overlays` in the human-owned `~/.config/pi/agent-policy.json` (one project, `/overlay link <path> --project`). A link loads the package's skills as a trust root in that repo only, its agents, and — from the `overlay.json` at its root — model roles, a theme and a `piSettings` bag. That config is pinned by a sha256 written at link time into `<agentDir>/skill-audit/linked/`; an unpinned or changed file is ignored until the human links again |
| Quality-Gate Extensions | `.pi/extensions/` | 38 extension files: `gates` (post-run quality warnings), `read-boundary-guard` (path boundaries and spec scope), `config-write-guard` (dialog before protected-config writes), `security-guard`, `sandbox-bash` (+ `sandbox-failsafe`) wrapping bash in the nono sandbox, registering `git_worktree` (its optional `repo` input creates and removes worktrees in another checkout the human marked reachable in the agent policy file, one audit line per call in `~/.config/pi/audit/git-worktree.jsonl`), and asking one startup question when started with `--no-sandbox` (a human session that answers yes runs without the sandbox and with every guard stood down, `lib/unguarded.ts`), `run-outside-sandbox` (one command outside nono after a dialog, a matching human-owned delegation file, or an agent approval the first agent granted with `approve_outside` — loader `lib/agent-policy.ts`, approval store `lib/outside-approvals.ts`), `land-pr` (the `land_pr` tool: one dialog lands a pull request — merge, fast-forward, sync, cleanup; human sessions only), `tool-guards` (also refuses long bash sleeps while this session's cmux workers are open), `degenerate-output`, `graphify-first-guard`, `model-roles-guard`, `skill-audit-gate` + `skill-import`, `skill-permissions` (a loaded skill's approved outside-sandbox commands skip the dialog), `subagent-delegation-policy`, `subagent-rules-injection` (injects `.pi/SYSTEM.md`, or forces a role's own `systemPrompt` when the role has one), `ocr-on-read` (image text for text-only sessions), `provider-quota` (`/quota`: cached provider quota readings, no network call), `vscode` (`/code`, `/c`: open VS Code in the session cwd), `plan-review` (`/plan`, `/p`: dispatch the agent to open Plannotator on the current diff or the latest spec/plan), `hindsight-repo` / `hindsight-personal`, `cmux-status`, `debug`, `wt-deps`, `package-patches`, UX footers (`usage-bar`, `zai-usage`, `cache-clock`), `cmux-orchestrate` (the `cmux_orchestrate` tool: the only agent route to cmux, whose socket the sandbox denies to bash; its `boot` may start a pi pane inside a reachable project's `.worktrees/` folder), …; shared helpers in `lib/`. Per-file contracts: `.pi/extensions/AGENTS.md` |
| Security Policy | `.pi/security/` | Security rules as data (`policy.ts`, `guard-core.ts`), the Claude/git hook CLI, and the docker/gh/ssh/glab command allow-list checkers (`docker-policy.ts`, `gh-policy.ts`, `ssh-policy.ts`, `glab-policy.ts` + their CLI files); consumed by `security-guard` and the `.pi/bin/guard` launcher (shared checker plumbing: `guard-harness.ts`) |
| Pi Packages | `.pi/settings.json` `globalPackages` | 12 entries: `@tintinweb/pi-subagents`, `pi-claude-bridge`, `@raquezha/noheadroom`, `pi-lens`, `pi-spark`, `@juicesharp/rpiv-ask-user-question`, `@juicesharp/rpiv-todo`, `pi-cache-optimizer`, `pi-insomnia`, `pi-compact-tools`, `pi-zentui`, and the local `./local-packages/pii-redaction.ts`. The sync writes the list into the global `packages` key, which Pi reads and imports; a project `packages` key would import every package twice |
| Config Sync | `scripts/sync-pi-config.ts` | Bidirectional sync of `.pi/` ↔ `~/.pi/agent/` with exclusions, managed-extension pruning, and `SYSTEM.md → CLAUDE.md` copy |
| Headroom | `headroom-compose.yml`, `scripts/headroom-up.sh` | Docker-based token-optimization service started before agent runs (port 8788) |
| PII redaction | `.pi/local-packages/pii-redaction.ts`, `presidio-compose.yml`, `scripts/presidio-up.sh` | Reversible PII tags on every model request via a local Presidio analyzer on port 5002 (en + de); see `docs/reference/pii-redaction.md` |
| Hindsight | `hindsight-compose.yml`, `scripts/hindsight-up.sh`, `.pi/extensions/hindsight-repo.ts`, `.pi/extensions/hindsight-personal.ts` | Memory server in Docker (API `127.0.0.1:8888`, web UI `:9999`); per-repo banks opt in via `piSettings.json`, personal bank via `hindsight-personal.ts`; see `docs/reference/hindsight.md` |
| MCP Gateways | `.pi/mcp.json`, `scripts/mcp-gateway-run.sh`, `scripts/mcp-gateways-install.sh` | Shared Docker MCP gateways on localhost: context7 (8812), fetch_web_search (8813); see `docs/reference/mcp-gateways.md` |
| Smoke Check | `scripts/smoke.ts` | Extension/resource discovery smoke check (`npm run smoke`) |
| Weigh | `scripts/weigh.ts` | Measures fixed context, settled startup, guard-code and test lines (`npm run weigh`); never edits config; see `docs/reference/startup-perf.md` |
| Changelog tools | `scripts/changelog-line.ts`, `scripts/changelog-check.ts` | `npm run changelog:line` adds a pull request's line under its merge date; `npm run changelog:check` lists merged pull requests without a line (preflight and before a merge, not the gate) |
| Tests | `test/` | Unit and integration tests covering guards, sync, delegation, and quality gates; `helpers/fake-pi.ts` fake runtime |
| Documentation | `docs/` | Architecture overview and reference docs |

## Dependency Direction

```text
src/main.ts
├── @earendil-works/pi-coding-agent (SessionManager, createAgentSession*, InteractiveMode, getAgentDir)
└── src/session-established-event.ts (type-only import)

src/session-established-event.ts
└── @earendil-works/pi-coding-agent (SessionContext type for the event augmentation)

.pi/extensions/*.ts
├── @earendil-works/pi-coding-agent (ExtensionAPI, tool/message event types)
└── .pi/extensions/lib/* (shared helpers: gate-checks, spec-scope, …)

test/*
├── src/* (tested modules)
├── .pi/extensions/* (guard suites driven via helpers/fake-pi.ts)
└── scripts/sync-pi-config.ts (sync suites)

scripts/*
└── Independent utilities (no cross-imports)
```

Key: `src/` depends only on the PI packages. Extensions depend on the PI packages plus their own `lib/`. Tests import whatever they verify. Scripts are independent of everything else.

## Key Decisions

- **Local-first runtime**: `npm run agent` and `npm run dev` run against the current project filesystem for direct repository inspection and file edits — no remote service dependency
- **Session continuity**: `SessionManager.continueRecent()` resumes sessions based on working directory, enabling persistent context across invocations
- **Extension-based architecture**: Plugins for skills, subagents, tools, and diagnostics loaded dynamically via `resourceLoader.getExtensions()`
- **Repo is the config source of truth**: `npm run pi:sync-global` (push) mirrors repo `.pi/` onto `~/.pi/agent` and is the primary direction — edit in the repo, then push. `npm run pi:pull-global` (pull) is the exception for hand edits made directly in the global runtime. Per-machine files (credentials, sessions, caches) are excluded in both directions, and pi's self-managed install (`install/`, `bin/pi`) is never deleted, overwritten, or imported. A push keeps the user's own defaults (`defaultProvider`, `defaultModel`, `enabledModels`, `theme`) and `packages` entries only the global file names (a linked personal overlay)
- **Sandboxed bash, fail closed**: every bash call runs inside the nono sandbox (`.pi/nono/pi-bash.json`); docker/gh/ssh/glab go through the `.pi/bin/guard` launcher (glab read-only); a missing or broken sandbox blocks bash rather than falling back to the built-in; on macOS every folder trusted by its path — the session folder, the git checkout and its worktrees, the skill library repo and its worktrees — also gets an exact-path write deny on itself and its ancestors (so it cannot be moved away and replaced), and a rule that cannot be built blocks bash; a human TUI session on macOS additionally gets read reach over the home folder's children except credentials (human reach; agent sessions unchanged — see `docs/reference/gates-and-guards.md`). `--no-sandbox` is the single switch out of the sandbox: honoured only in a human session, after one confirming question; spawned agents stay sandboxed and guarded
- **Skill audit gate, fail closed**: only skills with a matching `.pi/skill-audit/ledger.json` entry (name + whole-folder hash, verdict PASS or REVIEW) reach the model; `/skill-import` is the only entry path. Skill roots include a linked local package (a personal overlay), which verifies against its ledger in the agent dir. A project overlay's root comes from the human-owned policy file only — a cloned repo's own `.pi/settings.json` never adds a trust root — and any overlay folder inside the session cwd or a root the session can write is dropped, so no ancestor of it can sit at or below the cwd either
- **Overlay config is pinned, not trusted**: an overlay's `overlay.json` is agent-writable when the session works inside it, so `/overlay` hashes it at link time into `<agentDir>/skill-audit/linked/`. A changed or unpinned file contributes nothing until the human links again; the skills and agents still load
- **Symlink skill distribution**: Skills in `~/.pi/agent/skills/` are symlinked into Claude Code, Codex, and Copilot skill directories for cross-agent parity via `pisync`
- **Token-efficiency layering**: the noheadroom extension sends tool-result text to the local Docker Headroom proxy for compression before each model call; no other output rewriting happens in this repo
- **Strict TypeScript**: `strict: true`, `skipLibCheck: true`, ES2022 target, NodeNext module resolution

## Data Flow

Typical session lifecycle:

1. `preagent`/`predev` start the Headroom and Hindsight containers (`--quiet`, non-blocking)
2. `main.ts` starts → `SessionManager.continueRecent(cwd)` resolves the session file (new or resume)
3. `createAgentSessionRuntime()` bootstraps → `createAgentSessionServices()` wires providers, models, tools
4. `createAgentSessionFromServices()` creates the session → binds extensions
5. On first UI context: `session_established` event emitted via `extensionRunner.emit()`
6. `InteractiveMode` takes over → processes user input → routes to tools/subagents
7. Session state persisted to disk → available for resume via `continueRecent()`

> **A truncated response can select a compaction.** Upstream Pi documents it: "A provider context-overflow error or an early final `stopReason: "length"` can select one compact-and-retry recovery attempt." — `node_modules/@earendil-works/pi-coding-agent/docs/compaction.md:39`. So an unrelated-looking compaction may trace back to a truncated response. The recovery runs after the run ends and before a new prompt; whether it fires on the next restart is not stated upstream.

## Architecture Diagrams

### Runtime

How one session is assembled and where its calls end up. The extension list shows the guard set; the full 29-file contract lives in `.pi/extensions/AGENTS.md`.

```mermaid
flowchart TD
    entry["npm run agent / npm run dev"]
    main["src/main.ts — session bootstrap"]
    core["Pi core — SessionManager,<br/>agent services, InteractiveMode"]

    subgraph exts[".pi/extensions — guards (fail closed)"]
        sandbox["sandbox-bash (nono sandbox) + sandbox-failsafe<br/>docker/gh/ssh/glab via .pi/bin/guard"]
        boundary["read-boundary-guard,<br/>config-write-guard (protected config)"]
        security["security-guard (.pi/security/policy.ts)"]
        quality["gates, tool-guards, degenerate-output"]
        graphfirst["graphify-first-guard, model-roles-guard"]
        skillgate["skill-audit-gate, skill-import"]
        subagents["subagent-rules-injection,<br/>subagent-delegation-policy"]
        memory["hindsight-repo, hindsight-personal"]
        runtime["cmux-status, package-patches, wt-deps, debug,<br/>notify, usage-bar, zai-usage, cache-clock, provider-quota, …"]
    end

    subgraph pkgs["Pi packages (npm + local)"]
        pisub["@tintinweb/pi-subagents — Agent tool, roles"]
        bridge["pi-claude-bridge — Claude models via Claude Code"]
        noheadroom["@raquezha/noheadroom — compression"]
        pilens["pi-lens — LSP/AST tools"]
        others["pi-spark, rpiv-ask-user-question, rpiv-todo,<br/>pi-cache-optimizer, pi-insomnia, pi-compact-tools, pi-zentui"]
        pii[".pi/local-packages/pii-redaction.ts"]
    end

    subgraph providers["Model providers"]
        iq["iqRouter (default: grunt)"]
        zai["z.ai (GLM)"]
        claudemodels["claude-bridge (Claude)"]
    end

    subgraph sidecars["Local sidecars (Docker, localhost only)"]
        headroom["Headroom proxy<br/>127.0.0.1:8788"]
        presidio["Presidio analyzer<br/>127.0.0.1:5002"]
        hindsight["Hindsight server<br/>127.0.0.1:8888 (API), :9999 (web UI)"]
        mcpgw["MCP gateways<br/>127.0.0.1:8812 (context7), :8813 (fetch_web_search)"]
    end

    entry --> main
    main --> core
    entry -.->|"predev/preagent start<br/>Headroom + Hindsight containers"| sidecars
    core -->|"resourceLoader discovers and binds"| exts
    core -->|"package list in .pi/settings.json (globalPackages)"| pkgs
    core -->|"model calls"| providers
    noheadroom -->|"compress tool results"| headroom
    pii -->|"analyze and tag PII (--private)"| presidio
    memory -->|"store and recall (opt-in per repo)"| hindsight
    core -->|"MCP (codemode)"| mcpgw
```

### Config flow

Repo `.pi/` is the source of truth. Per-machine state never syncs.

```mermaid
flowchart LR
    subgraph repo["repo — .pi/ (source of truth)"]
        tracked["settings.json, extensions/, skills/, skill-library/,<br/>agents/, security/, nono/, bin/, patches/,<br/>model-roles.json, headroom/settings.json"]
    end

    subgraph machine["machine — ~/.pi/agent (global PI runtime)"]
        synced["synced mirror of the tracked tree"]
        per["per-machine state — never synced:<br/>auth.json, sessions/, npm/, models.json,<br/>skill-import.json, subagents.json, zentui.json + themes/,<br/>mcp-*, sandbox-run/, claude-bridge state, crashes.json, install/ + bin/pi"]
    end

    tracked -->|"push (primary): npm run pi:sync-global<br/>mirror + prune; --dry-run first, --allow-delete for deletes"| synced
    synced -->|"pull (exception): npm run pi:pull-global<br/>after hand edits in the global dir"| tracked
    synced -.->|"sync never touches these"| per
```

### Skill path

Only ledgered skills reach the model; `/skill-import` is the single entry path.

```mermaid
flowchart TD
    roots["skill roots<br/>.pi/skills/ (project, auto-listed)<br/>.pi/skill-library/ (on-demand, via use-skill-library)<br/>package skills (pi-subagents, noheadroom, pi-lens)<br/>linked local package skills (a personal overlay)<br/>project overlay skills (only in the repo its policy entry names)"]
    ledger[".pi/skill-audit/ledger.json<br/>name + whole-folder tree hash + verdict (PASS/REVIEW)"]
    gate["skill-audit-gate"]
    model["the model sees the skill<br/>(skills prompt list, /skill:name)"]
    blocked["skill blocked<br/>(no entry, hash mismatch, or missing ledger)"]
    import["/skill-import<br/>stage + skill-audit + human dialog"]

    roots --> gate
    ledger --> gate
    gate -->|"matching entry"| model
    gate -.->|"no match"| blocked
    import -->|"writes the ledger entry<br/>after a yes in the dialog"| ledger
```
