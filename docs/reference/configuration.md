# Configuration and state files

This is the reference for every config and state file this repo uses. Install steps live in [docs/setup.md](../setup.md); the sync mechanics in [scripts/sync-pi-config.md](../../scripts/sync-pi-config.md); guards in [gates-and-guards.md](gates-and-guards.md).

All paths below assume the default agent directory `~/.pi/agent`. `PI_CODING_AGENT_DIR` overrides it everywhere (see the [environment-variable table](#environment-variables)).

## Synced vs per-machine

The repo is the source of truth; the machine runs a copy:

- **`.pi/` in this repo** — tracked in git. Edit here.
- **`~/.pi/agent`** — the live global runtime the `pi` command loads. `npm run pi:sync-global` (push) mirrors the repo's `.pi/` there. `npm run pi:pull-global` (pull) mirrors it back.

A push mirrors and deletes: it removes global files the repo lacks (it stops first and prints the list until you rerun with `--allow-delete`; run `--dry-run` to preview). Extension-directory leftovers are deleted only when the repo's git history shows this branch once tracked and later deleted that exact path and the working tree still holds that extension directory — everything else there stays, as does everything when git cannot answer. It copies file modes (an executable stays executable), checks the security policy first, and copies `.pi/SYSTEM.md` to `~/.claude/CLAUDE.md`. A pull mirrors the global tree into the repo and deletes repo-only files, but it keeps local-only extension files, every ledgered skill folder, and the audit ledger itself. Neither direction deletes `mcp.json` as target-only (it merges instead), and neither direction syncs `crashes.json` (pi's own crash log: a push must not delete it, a pull must not import it). pi's self-managed `install/` and `bin/pi` are one-sided: a push never copies, overwrites, deletes, or lists the global copies — deleting either removes the running pi; a pull imports nothing from the global install and deletes a repo-side twin like any other target-only file. Push details, exclusions, and the security-policy check: [scripts/sync-pi-config.md](../../scripts/sync-pi-config.md).

Both directions take `--json` (dry run and real run): the sync prints one JSON object on stdout — `mode`, `dryRun`, `updated`, `deleted`, `directoriesRemoved`, `protectedChanges` — instead of the text report, so a caller can compare runs exactly; errors still exit 1 with the message on stderr. The `land_pr` tool uses it to compare the shown lists with the real sync run.

Files that never sync either direction (`EXCLUDED_TOP_LEVEL_PATHS` in `scripts/sync-pi-config.ts`, per-machine because they hold credentials, machine-local paths, or runtime state):

| Top-level path in `~/.pi/agent` | Why it is per-machine |
| --- | --- |
| `auth.json`, `models.json` | Provider credentials |
| `sessions/` | Session transcripts |
| `npm/` | Installed Pi packages |
| `trust.json` | Project trust decisions |
| `AGENTS.md` | The repo's top-level `.pi/AGENTS.md` is project-local navigation; nested `AGENTS.md` files do sync |
| `skill-import.json`, `subagents.json` | Hold machine-local paths / runtime display flags |
| `zentui.json`, `themes/` | UI preferences |
| `mcp-auth.json`, `mcp-project-approvals.json`, `mcp.log`, `mcp-cache.json`, `models-store.json`, `mcp-last-seen-version.json` | MCP/OAuth runtime state |
| `claude-bridge.json`, `claude-bridge-diag.log`, `claude-bridge/` | claude-bridge provider state |
| `pi-cache-optimizer-stats.d/`, `compact-tools-notices/` | Package runtime state |
| `sandbox-run/`, `sandbox.json` | Live per-session sandbox settings; a push that deletes them kills bash in running sessions |
| `state` | Leftover state from an older security-guard version; nothing writes it now. Delete the folder by hand when convenient |
| `crashes.json` | pi's own crash log (uncaught-exception records), written by the runtime at the top level of the agent dir: a push must not delete it, a pull must not import it into the repo |

pi's self-managed install — `install/` and the `bin/pi` launcher — is guarded via its own preserve rule rather than `EXCLUDED_TOP_LEVEL_PATHS` (the rest of `bin/` syncs): a push never copies, overwrites, deletes, or lists the global copies, and a pull imports nothing from the global install but deletes a repo-side twin like any other target-only file.

Two files merge instead of overwrite:

- **`settings.json`**: repo keys win over global keys — with one exception on a push: `defaultProvider`, `defaultModel`, `enabledModels` and `theme` are first-install defaults, so a value the global file already has stays (the repo value lands only when the key is missing; `enabledModels` is kept whole, never merged). The tracked package list merges by identity — the project's `globalPackages` entries merge into the global `packages` array (an npm spec by package name, any other entry by exact string or its `source`; the global entry wins on a match, an entry only the global file names (for example a linked personal overlay) survives a push, and a non-string entry is kept). Machine-local keys (`lastChangelogVersion`) stay. Any other key you edit in the global file is overwritten by the next push, so make durable changes in the repo's `.pi/settings.json` and push; pick a model per session with `/model` (it never changes the startup default) or per run with `pi --model <pattern>`.
- **`mcp.json`**: servers merge by name; on a conflict the global entry wins, and a server only the global file names (for example your own `atlassian` entry) survives a push.

## Protected config

Entries of any `.pi` folder — this repo's, a nested project's, any depth, case-insensitive — and of `~/.pi/agent`: `extensions/`, `nono/`, `security/`, `bin/`, `npm/`, `local-packages/`, `settings.json`, `agents/`, `subagents.json`, `mcp.json`, `mcp-adapter.json`, `models.json`, `model-roles.json`, `patches/`, `headroom/`, `outside-approvals/`. Why these: later sessions load, execute, or route them (extensions and guards are code; `nono`, `security`, `bin` are sandbox rules; the JSON files configure tools and model routing). One list (`lib/protected-config.ts`) feeds every consumer below, so they cannot drift.

Three layers guard them:

- **Tool dialog** (`config-write-guard.ts`): before `write`, `edit`, `ast_grep_replace` (apply), or `lsp_navigation` `rename`/`rename_file`/`executeCommand` (apply) touches one, Pi asks: "Allow once", "Allow config edits for this session", or "No". The dialog waits until answered (Pi repeats its desktop reminder every 5 minutes, at most 12 times); a dismissal blocks the call with `NEEDS_HUMAN`. The session choice covers only the session's own project `.pi`; `~/.pi/agent` and other repos' `.pi` ask on every call. Without a UI — subagents, print mode — the call is blocked with `NEEDS_HUMAN`; there is no bypass flag. Reads never block.
- **Bash sandbox**: per-session Seatbelt rules (macOS) deny writes and links to the protected entries under any `.pi` in the session folder, so sandboxed bash cannot change them; `git checkout`, `rebase`, `stash pop`, `pull`, and `npm run pi:pull-global` fail from sandboxed bash when they rewrite one. On Linux no such deny exists (Landlock cannot deny inside a granted folder); the tool guard is the only layer there.
- **Sync listing**: a push — real or `--dry-run` — prints a `Protected config changes (<n>)` heading with one line per changed path (only when there is at least one) before the change summary. A real push has already written those files when the list appears, so run `npm run pi:sync-global -- --dry-run` first to review them before anything goes live.

Details: [gates-and-guards.md](gates-and-guards.md) (Config write guard).

## Repo-tracked config files

### `.pi/settings.json` — Pi settings and package list

- **Paths**: `.pi/settings.json` (repo, tracked) → `~/.pi/agent/settings.json` (merged).
- **Synced**: yes, merge-synced (see above).
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo; the runtime adds `lastChangelogVersion` on the global copy; `pi install`/`pi remove` add or drop `packages` entries on the global copy.
- **Purpose**: default provider and model, the model patterns, the packages Pi installs and loads, and UI switches.
- **Keys** (defaults per the Pi settings reference, pi 1.7.0):

| Key | Type | This repo | Effect |
| --- | --- | --- | --- |
| `defaultProvider` | string | `iqRouter` | Startup provider |
| `defaultModel` | string | `grunt` | Startup model |
| `enabledModels` | string[] | `zai/glm-5.[3-9]*`, `claude-bridge/claude-*-5-[2-9]*`, `iqRouter/*` | Patterns for startup selection and model cycling |
| `globalPackages` | array | 12 entries: 11 npm specs + `./local-packages/pii-redaction.ts` | The tracked global package list. The sync writes it into the global `packages` key, which Pi reads and imports; a project `packages` key would import every package twice. Local packages run before npm packages |
| `extensions` | string[] | `[]` | Extra extension files or directories |
| `theme` | string | `my-dark` | Theme name (file in `~/.pi/agent/themes/`; default `system`) |
| `hideThinkingBlock` | boolean | `true` | Hide thinking blocks in the transcript (default `false`) |
| `collapseChangelog` | boolean | `true` | Condensed changelog after an update (default `false`) |
| `notices.cacheMisses` | boolean | `true` | Notice when a response re-bills a big prompt-cache slice (default `false`) |
| `notices.cacheWarming` | boolean | `true` | Show cache-warming request costs (default `false`) |
| `notices.compactionCosts` | boolean | `true` | Show compaction and branch-summary costs (default `false`) |
| `notices.reasoningDrops` | boolean | `true` | Notice when a provider drops reasoning items (default `false`) |

The `notices` object needs Pi's newer settings schema (verified against the installed Pi 1.7.0; the repo's pinned SDK copy in `node_modules` is 1.5.2, which only knows the older `showCacheMissNotices` boolean).

- **Example**: the file itself.
- **Missing or wrong**: without the push, `pi` runs none of this stack. A wrong `defaultProvider`/`defaultModel` that does not resolve in `models.json` gives a "No model or provider" error at startup.

### Global `models.json` — providers and API keys

- **Paths**: `~/.pi/agent/models.json` (per-machine, holds keys; never synced). The repo ships `.pi/models.json` as a tracked placeholder: one `lmstudio` provider (`baseUrl` `http://127.0.0.1:1234/v1/`, `api` `openai-responses`, `apiKey` the literal string `lmstudio`, empty `models`). Copy that shape, not any real key.
- **Synced**: no (`models.json` is excluded; the repo placeholder is inert to Pi — Pi reads only the agent-dir file).
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, by hand; `pi login`/`/login` writes OAuth flows into `auth.json` instead. For one non-secret field (for example `maxTokens`), run `scripts/model-field-set.ts` in a normal terminal — it refuses routing and secret fields and writes atomically ([setup.md](../setup.md) step 6.1). For the `promptCache` TTL metadata that arms pi's cache warmer for the subscription models (z.ai GLM, the bridge's Claude models), run `scripts/cache-warm-metadata.sh` — the same safety rules, plus `--remove` to undo ([setup.md](../setup.md) step 6.14).
- **Purpose**: defines providers, their endpoints, and model lists. `defaultProvider`/`defaultModel` in settings must resolve here.
- **Keys** (`providers.<id>`): `name`, `baseUrl`, `apiKey` (a literal, `"$ENV"` interpolation, or `"!command"` output), `api` (e.g. `openai-responses`, `anthropic-messages`), `oauth`, `headers`, `compat`, `authHeader`, `models[]` (`id` required; plus `name`, `reasoning`, `thinkingLevelMap`, `cost`, `contextWindow`, `maxTokens`, …), `modelOverrides`. Full reference: `node_modules/@earendil-works/pi-coding-agent/docs/models-configuration.md` after `npm install`.
- **What breaks**: a missing or wrong provider entry is the top cause of "No model or provider" errors. The sandbox denies reads of this file and of `auth.json`, so agents cannot print your keys.
- **Secret**: provider API keys live here. Never commit a real one; the repo placeholder's `lmstudio` value is a literal, not a secret.

### `auth.json` — login state

- **Path**: `~/.pi/agent/auth.json` (per-machine, sync-excluded).
- **Who writes it**: the Pi runtime, through `pi login <provider>` and `/login`/`/logout`.
- **Purpose**: saved API keys and OAuth credentials for providers.
- **What breaks**: a deleted file just means logging in again. The sandbox denies reads of it.

### `.pi/model-roles.json` — role-to-model map

- **Paths**: `.pi/model-roles.json` (tracked) → `~/.pi/agent/model-roles.json`.
- **Synced**: yes, plain file copy.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo. Edit here, then `npm run pi:sync-global`.
- **Purpose**: which model and thinking levels each agent role may use, with ordered alternatives and a one-line description per role. `model-roles-guard.ts` blocks `Agent` calls whose model is not in this file or whose thinking level the file does not allow for it, and fills role-named spawns from the role of the same name, so it is the allowlist for delegated models.
- **Keys**: `roles` → one entry per role: `description` (required in the shared file, optional in the local file; one line without control, separator or bidi-override characters, no leading or trailing whitespace, at most 500 characters), `model` (string), `thinking` — one level (`minimal|low|medium|high|xhigh|max`) or a list of levels (every listed level is allowed, the first is the default) — and optional `alternatives` (ordered array of `{model, thinking?}`; an alternative's own `thinking` pins that level or a list of them (first is the default), without one it may use the role's levels). The old `fallback` key is still read as an alias (it also accepts a lone object, its old form; `alternatives` takes an array only); both keys in one role is an error. A role may also carry `systemPrompt` — an absolute or `~/` path to a `.md` file that becomes the role's agents' whole system prompt (they get that file plus a fixed safety block, not `SYSTEM.md`, `AGENTS.md` or `SUBAGENT.md`); the syntax is checked at load, the file at use (guard, `cmux_orchestrate boot`, and the session), and a missing or unsafe file fails closed for that role alone — the spawn or boot is refused, other roles are unaffected. Required roles: `lead`, `review`, `implementation`, `research`; `orchestrator` is optional; any other name matching `[a-z][a-z0-9-]{0,31}` is valid when a file defines it. A role may be a bare array instead of an object — then it is read as its own chain (first entry is the default, every entry at a fixed level). An optional top-level `models` key sits beside `roles` and is not part of role resolution: a reference table mapping each `provider/id` to `{intelligenceIndex, baseModel?}` — its Artificial Analysis Intelligence Index at peak effort and the model's underlying name — so an agent can compare how capable the offered models are; a malformed entry fails closed like a bad role.
- **Local roles file**: `~/.config/pi/model-roles.local.json` (override: `PI_MODEL_ROLES_LOCAL`), human-owned, never synced, optional; example in `examples/machine-config/pi/model-roles.local.json`. Every reader merges it over the shared file per role, local wins; a missing file changes nothing. It must be a regular file, not a symlink, owned by you, with no group or other write (`chmod 600`), and valid; otherwise loading fails closed with the file and the reason, no role resolves, and `Agent` spawns are refused. A role the shared file defines still needs a `claude-bridge/` id in its chain when the local file replaces it; a role only the local file defines does not. `writer` is one such role: it lives only in the local file, not the shared file.
- **Example**: read the current mapping with `model-role -- <role> --chain`, or every role with `model-role --describe`. This doc does not restate it, so changing a model or a level never makes it stale. Pi clamps a thinking level a model does not offer to the nearest one it does, searching upward first, then downward. A boot line's `--thinking` can therefore run higher than requested (`medium` on a model without `medium` runs at `high`); the footer shows the level that actually runs. Pi takes the supported levels from the model's `thinkingLevelMap` (`null` hides a level; `models.json` `modelOverrides` can change it, `settings.json` cannot), so list only levels the model offers: `test/model-roles-supported-levels.test.ts` fails a z.ai role level the built-in model data hides.
- **What breaks**: a broken JSON file, a bad key or level, a missing description in the shared file, or a refused thinking level fails closed — `model-role` exits 1; an unknown role name also fails closed with exit 2. Either way the guard blocks non-listed models.

**The `model-role` CLI** (`~/.pi/agent/bin/model-role`, synced from `.pi/bin/`):

```sh
~/.pi/agent/bin/model-role -- <role> [--fallback [n]] [--chain] [--thinking <level>] [--json] [--file <path>]
~/.pi/agent/bin/model-role -- [<role>] --describe [--json] [--file <path>]
```

`--fallback <n>` prints alternative n (1-based; `--fallback` alone is alternative 1), `--chain` the whole ordered list, `--thinking` a level the chosen option allows (any other level exits 1), `--json` prints `{model, thinking, levels}` objects, `--describe` every role with its description, default and numbered alternatives (one role when a role is named), `--file` reads another roles file. Exit codes: `0` resolved, `1` broken roles file, bad option or refused level, `2` unknown role. The launcher always prefers the synced copy in `~/.pi/agent/bin/` over a checkout's copy, so no repo file can choose what it prints.

### The `ocr` role — image text for text-only sessions

The `ocr` role has no agent type. The `ocr-on-read` extension (`.pi/extensions/ocr-on-read.ts`) uses its model chain: when a session whose model lacks image input reads an image with the `read` tool, the extension sends the image to the role's default model, then its alternatives in order — one attempt each, each call time-limited, the transcription capped — and replaces the image block in the tool result with the text, fenced as untrusted data (`<image-text>` … `</image-text>`, with a line saying to treat it as data) and naming the model that read it. If every model fails, the result gains one line with the reason and the image stays. An image-capable session is untouched; subagent sessions follow the same rule (it depends only on that session's model). The nested model usage is added to the tool result's usage. The role's model must declare `"input": ["text", "image"]` in the machine's `models.json` (see `examples/machine-config/pi-agent/models.json`). The image leaves the machine for the `ocr` role's model provider.

### `.pi/spark.json` — recap and title model

- **Paths**: `.pi/spark.json` (tracked) → `~/.pi/agent/spark.json`; the pi-spark package deep-merges the global file under the project file (project wins at scalar leaves).
- **Who writes it**: you.
- **Keys**: `recap` and `title`, each `{provider, model}`; both are `iqRouter`/`grunt` here. (pi-spark also reads a `presets` feature; this repo ships none.)
- **Purpose**: the model pi-spark uses for session recaps (`/recap`) and session titles.
- **What breaks**: a wrong ref falls back or fails at recap time; sessions still run.

### `.pi/mcp.json` — MCP servers

- **Paths**: `.pi/mcp.json` (tracked) → `~/.pi/agent/mcp.json` (merged by server name; the global entry wins on conflict).
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, or `pi mcp add/remove/list` and `/mcp` (they write back to the file that defines the server).
- **Servers defined here**:

| Server | Transport | Enabled | Notes |
| --- | --- | --- | --- |
| `MCP_DOCKER_PLAYWRIGHT` | `docker mcp gateway run --profile playwright` | `false` | Browser automation; enable via `/mcp` |
| `MCP_DOCKER_CONTEXT7` | `url` `http://127.0.0.1:8812/mcp` | yes | Library docs; `Authorization` header runs `!echo Bearer $(cat ~/.config/pi-mcp-gateway/token)` |
| `MCP_DOCKER_FETCH_WEB_SEARCH` | `url` `http://127.0.0.1:8813/mcp` | yes | Fetch and web search; same token header |

Every server sets `exposure: "codemode"`. A `!`-prefixed header value runs a shell command (the command must be the whole value); `${VAR}` interpolates. Project MCP loads only in a trusted project (see [trust.json](#trustjson--three-different-things)). The repo ships no `atlassian` server: a user who needs Jira or Confluence adds their own entry to `~/.pi/agent/mcp.json` (a push keeps it — see the merge rule above).

- **What breaks**: the two `127.0.0.1` servers need the shared Docker MCP gateways and their bearer token — one-time setup in [mcp-gateways.md](mcp-gateways.md). Without it both fail to connect.

### `.pi/mcp-adapter.json` — legacy, not in the repo

This file configured the removed `pi-mcp-adapter` package, which replaced Pi's built-in MCP support with direct stdio profiles. Status at this commit:

- It is **not tracked** — a fresh clone does not have it. It survives only as an untracked leftover in older checkouts.
- **Protected**: a leftover copy still asks first on edits ([Protected config](#protected-config)).
- The `pi-mcp-adapter` package is not installed on this machine.
- Pi now uses built-in MCP (`.pi/mcp.json` above). If you find a leftover `.pi/mcp-adapter.json`, it is safe to delete.

### `.pi-lens.json` — pi-lens tool switches

- **Paths**: `.pi-lens.json` (tracked, repo root, this repo only; not synced) and `~/.pi-lens/config.json` (per-machine, every project; example in `examples/machine-config/pi-lens/config.json`).
- **Who writes it**: you. pi-lens never writes it; start a new session after a change.
- **Purpose**: `tools.<name>.enabled: false` removes a pi-lens tool from the tool list. Off here: `project_report` and `effective_config`, which no session called in 14 days. The nearest file wins per field.
- **What breaks**: nothing; turn a tool back on with `"enabled": true`.

### `.pi/subagents.json` — subagent scheduling switch

- **Paths**: `.pi/subagents.json` (tracked, `{"schedulingEnabled": false, "workflowToolExposure": "skill"}`) and `~/.pi/agent/subagents.json` (per-machine, sync-excluded, runtime display flags like `showModel`).
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, on both levels. The extension writes the global one at runtime.
- **Purpose**: `"schedulingEnabled": false` turns off pi-subagents' background scheduled jobs (files under `.pi/subagent-schedules/`). The skill-audit gate reads the effective value the same way pi-subagents does: the repo's `.pi/subagents.json` overrides the global `subagents.json`, and only boolean `false` turns scheduling off.
- **`workflowToolExposure`**: `"skill"` keeps the `SubagentWorkflow` authoring manual out of the tool description; the tool carries one line that points to pi-subagents' `workflow-authoring` skill, which the model must read before it writes a workflow script. The skill-audit gate keys package skills by installed version, so that skill needs a ledger entry for the installed pi-subagents version; without one its text is untrusted data, and the model writes scripts without the reference. The package default `"inline"` sends the whole manual in every session; `"deferred"` hides the tool until searched.
- **What breaks if missing**: this repo's copy disables scheduling here. **Until the global `~/.pi/agent/subagents.json` also has `"schedulingEnabled": false`, every `Agent`/`SubagentWorkflow` call in any other repo is blocked (fail closed).** Set it once per machine — a setup step in [docs/setup.md](../setup.md).

### `~/.pi/agent/skill-import.json` — where `/skill-import` installs

- **Path**: `~/.pi/agent/skill-import.json` (per-machine, sync-excluded; a push must not delete it).
- **Who writes it**: you, once, by hand.
- **Keys**: `{"libraryRepo": "<absolute path to the repo that holds .pi/skill-library>"}`.
- **Purpose**: `/skill-import` installs new skills into that repo's library. It also decides which audit ledger counts: only a session whose cwd is that repo (or one of its git worktrees) verifies against the project ledger; every other cwd uses the global one.
- **What breaks**: without the file `/skill-import` refuses to run. A symlinked or doubly hard-linked file counts as missing (deliberate: a link could be rewritten through a path the guards never see).

### `.pi/skill-audit/ledger.json` — the skill trust store

- **Paths**: `.pi/skill-audit/ledger.json` (tracked) → `~/.pi/agent/skill-audit/ledger.json` (a push copies the project ledger to the global one).
- **Who writes it**: **only `/skill-import`**. Every other writer is vetoed: `write`, `edit`, and bash tokens reaching `.pi/skill-audit/` anywhere, or the global ledger folder or `skill-import.json`, are refused; ledger writes take an exclusive `ledger.json.lock`. Reading it is allowed (git needs it).
- **Purpose**: the fail-closed trust store behind the skill gate. A skill reaches the model only with a matching entry: same name, same whole-folder tree hash, verdict `PASS` or `REVIEW`.
- **Schema**: `{"schema": 1, "entries": [...]}`, each entry:

| Field | Meaning |
| --- | --- |
| `key` | `${locationKind}:${name}` — the identity a folder verifies against |
| `name` | Skill folder name |
| `locationKind` | `project-skills`, `library`, `global-skills`, `agents-skills`, or `package:<pkg>@<version>` (then the key is `package:<pkg>@<version>:<name>`) |
| `treeSha256` | SHA-256 over the whole skill folder |
| `verdict` | `PASS` or `REVIEW` (both load; `BLOCK` never lands in the ledger) |
| `auditedAt` | ISO timestamp |
| `source` | Where it came from (e.g. `global`) |
| `commit` | Commit sha or `null` |
| `approvedBy` | `human-dialog` (the dialog is the trust anchor) |
| `permissionsSha256` | Optional. Fingerprint of the skill's approved `pi-permissions.json`; absent (all entries written before skill permissions existed, and every "Skip permissions") = the skill's permissions are off |
| `riskTier` | Optional. Auditor-assigned risk tier (L0 safe, L1 low, L2 elevated, L3 destructive) from the audit reply's `Risk tier:` line; absent = audited before tiers existed or no valid tier line; no gate or grant reads it |

- **Mirror rule**: a `global-skills:<name>` folder is the sync-push mirror of the repo's `.pi/skills/<name>`, and the push copies the project ledger to the global one — so the mirror verifies against either `global-skills:<name>` or `project-skills:<name>`; one name, hash decides. Every other kind keeps its single key. `/skill-import --reaudit <name>` treats a byte-identical `~/.pi/agent/skills/<name>` copy the same way: it is the project skill, not a rival — one audit, one dialog, one ledger entry under the project key; a copy whose bytes differ still refuses as ambiguous. Every approved re-audit writes a fresh `auditedAt`, with the key and hash unchanged when the bytes are.
- **What breaks**: a missing, unreadable, non-regular, symlinked, or extra-hard-linked ledger blocks **every** skill (fail closed; there is no flag or env-var bypass; the only exception is a skill whose real path lies under `~/.mate/companions/`, which loads with a warning and no grants). A folder that changed after its audit fails with `hash mismatch` — fix with `/skill-import --reaudit <name>`.

### `pi-permissions.json` — a skill's outside-sandbox commands

- **Path**: `<skill folder>/pi-permissions.json`, inside the audited folder (the tree hash covers it).
- **Who writes it**: the skill author. It does nothing until a human approves it in `/skill-import` (separate dialog; the ledger stores `permissionsSha256`).
- **Purpose**: lists the commands `run_outside_sandbox` may run without a dialog while the skill is loaded in an interactive lead session.
- **Schema**: `{"version": 1, "note"?: string, "outside": [{"exact" | "prefix": string, "cwdRoots"?: [paths]}]}`, closed; `{skillDir}` stands for the skill folder. Example: `examples/skill-permissions/pi-permissions.json`; hard limits: [gates-and-guards.md](gates-and-guards.md) ("Skill permissions").
- **What breaks**: an invalid file grants nothing (the import dialog says why). Editing it un-trusts the skill until `/skill-import --reaudit <name>`.

### `trust.json` — three different things

The name means three different things in this stack. Keep them apart.

**(a) Pi core project trust — stored in `~/.pi/agent/trust.json`.**
Pi asks before it loads executable project content. A trust decision is required when Pi finds, from the working directory: `.pi/settings.json`, `.pi/mcp.json`, `.pi/extensions`, `.pi/skills`, `.pi/prompts`, `.pi/themes`, `.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`, or a project `.agents/skills` (in the directory or an ancestor). A bare `.pi` folder needs no trust. Granting trust loads project settings, MCP servers, extensions, skills, prompt templates, themes, and system-prompt files; declining skips them (context files like `AGENTS.md`/`CLAUDE.md` load regardless — treat them as untrusted input). How a project becomes trusted, in order: a CLI `--approve`/`-a` (or `--no-approve`/`-na`) override; then an extension handling the `project_trust` event; then a saved decision — stored in `~/.pi/agent/trust.json`, keyed by canonical directory path, nearest ancestor winning (written by `/trust` or the startup prompt); then the `defaultProjectTrust` setting (`ask` default; agent-dir settings only). This repo's Hindsight wrapper also keys on it: repo memory loads only in interactive sessions of a trusted project (`.pi/extensions/hindsight-repo.ts`). Source: the Pi package docs, `node_modules/@earendil-works/pi-coding-agent/docs/security.md` ("Understand project trust") and `dist/core/trust-manager.js` (`join(agentDir, "trust.json")`).

**(b) The removed repo `.pi/trust.json` allowlist.**
The read-boundary guard once read a project `.pi/trust.json` as an allowlist of extra readable paths. It has been ignored since 2026-11-30: the agent can write inside the project, so the file could grant the agent any path it wanted. Do not create one; the guard ignores it, and `.gitignore` still lists the name to keep accidents out of commits.

**(c) pi-subagents package-resource trust.**
`@tintinweb/pi-subagents` decides which package-declared agents and workflows (from a project's `settings.json` `packages`) are visible. It seeds its state from **pi's** saved decision in the same `~/.pi/agent/trust.json` (nearest ancestor wins; no saved decision means trusted only when `defaultProjectTrust` is `"always"`), and corrects it from `ctx.isProjectTrusted()` at session start. Source: `@tintinweb/pi-subagents/src/package-resources.ts`.

**What a setup guide should say instead of "create trust.json yourself"**: run `pi` once inside this repo and answer the trust prompt (or run `/trust` there). Pi writes `~/.pi/agent/trust.json` itself; a hand-written file is both unnecessary and (for the removed allowlist meaning) ignored.

### `piSettings.json` — per-repo memory opt-in

- **Path**: `piSettings.json` at a repository's top folder (this repo ships `{"useMemory": true}`), or in a folder that is inside no git repository; then only that folder itself counts.
- **Synced**: n/a (repo-level file, not part of `.pi/`).
- **Who writes it**: you, per repository.
- **Keys**: `useMemory`. **Only the exact boolean `true` opts in.** Off is: `"true"` as a string, any other value, invalid JSON, a missing file, a symlink, a file over 4 KB, a comma in the worktree or the main checkout path, or a folder inside no git repository whose start folder holds no file of its own.
- **Purpose**: switches this repo's Hindsight memory bank on. The wrapper sets `HINDSIGHT_OPT_IN_ONLY`, `HINDSIGHT_OPT_IN_PATHS`, `HINDSIGHT_BANK_ID`, and (when unset) `HINDSIGHT_API_URL` (`http://127.0.0.1:8888`), `HINDSIGHT_SERVER_MODE` (`self-hosted`), `HINDSIGHT_PAGE_REFRESH_EVERY_TURNS` (`10`), `HINDSIGHT_PAGE_SEARCH_LIMIT` (`3`) and `HINDSIGHT_REFLECT_BUDGET` (`mid`); a human-set value wins. Bank id: `coding-agent::<main-checkout-folder>-<first 8 hex of the SHA-256 of its absolute path>`; linked worktrees share the main checkout's bank.
- **Clone warning**: a cloned repo can carry this file and switch memory on for itself — its text then goes to its own bank on your machine. Check `piSettings.json` in repos you clone. Full behavior: [hindsight.md](hindsight.md).

### `~/.hindsight/coding-agent.json` — Hindsight server config

- **Path**: `~/.hindsight/coding-agent.json`, mode 600. Reference copy without the token: [hindsight/coding-agent.json](hindsight/coding-agent.json).
- **Who writes it**: you, from the reference copy, **before** installing the runtime (the installer picks the vendor cloud without it).
- **Keys**: `serverMode` (`self-hosted`), `apiUrl` (`http://127.0.0.1:8888`), `apiToken` (generate once with `openssl rand -hex 32`; this is the secret — never commit it), `autoUpdate` (`false`), `optInOnly` (`true`), `autoInject` (`"recall"`), `recallOptions.types` (`["world","experience","observation"]`). Kill switch: `"disabled": true`. **Do not set** `optInPaths`, `mapPathToBank`, `bankId`, `bankIdTemplate`, or `dynamicBankId` — a value there overrides the repo wrapper.
- **What breaks**: `scripts/hindsight-up.sh` reads the iqRouter key from `~/.pi/agent/models.json` and this token, and exports both for compose; either missing and the server quietly does not start. Load knobs and housekeeping: [hindsight.md](hindsight.md).

### `.pi/nono/pi-bash.json` — the bash sandbox profile

- **Paths**: `.pi/nono/pi-bash.json` (tracked) → `~/.pi/agent/nono/pi-bash.json`; each session renders it into `~/.pi/agent/sandbox-run/<pid>-<hex>.json`.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo. The human-side extensions go in `~/.config/nono/pi-local.json` instead.
- **Purpose**: the nono capability profile for every bash command. Highlights: workdir read-write; node/python/rust/git groups allowed; writes only to temp dirs, `~/.pi-sandbox`, and (macOS) cmux's cache `~/Library/Caches/cmux`; reads limited to agent dirs plus macOS `~/Projects` and `~/Library/Preferences` — no personal folder is granted (a notes vault or `~/Documents` needs a `read` grant in `~/.config/nono/pi-local.json`) — and `read_file` reaches `~/.pi/agent/model-roles.json` plus, on macOS, `~/.config/pi/model-roles.local.json` (on Linux add that path to `pi-local.json` if you use a local roles file); denies `~/.pi/agent/auth.json`, `~/.pi/agent/models.json`, `~/.claude/.credentials.json`, `~/.config/gh`; env-var names matching `*TOKEN*`/`*SECRET*`/`*PASSWORD*`/`*PASSWD*`/`*API_KEY*`/`*_KEY`/`*CREDENTIAL*`/`*AUTH*` are filtered; npm cache redirected into `~/.pi-sandbox/npm-cache`; `docker`, `ssh`, `gh`, `glab` are intercepted to `bin/guard <tool>` (ssh, gh, glab on macOS); macOS seatbelt rules deny real `.env` files while allowing `.example/.sample/.template/.dist/.defaults/.vault` variants.
- **What breaks**: an invalid profile blocks bash entirely (fail closed), as does a missing `nono` binary (>= 0.82.0). `nono why --self --path <p> --op read` explains any denial.

### `~/.config/nono/pi-local.json` — human-owned sandbox grants

- **Path**: `~/.config/nono/pi-local.json` (per-machine). `PI_NONO_LOCAL` overrides the path.
- **Who writes it**: you, by hand. It is the only way to widen standing read reach.
- **Schema** (validated by this repo, `lib/extension-helpers.ts`): only `meta` and `filesystem` at the top; under `filesystem`, only `allow`, `read`, `write`, `allow_file`, `read_file`, `write_file`, each a list of path strings or `{"path": ..., "when": "macos"|"linux"|[...]}`. Grants only — any deny, socket, or command-policy key throws. A path entry of `/`, `~`, or `$HOME` is rejected as too broad.

```json
{
  "filesystem": {
    "read": [
      "/Users/you/Notes",
      { "path": "/opt/somewhere", "when": "linux" }
    ]
  }
}
```

- **What breaks**: an invalid file **blocks bash** (in the read-reach path its entries just stop counting). Keep it grants-only and minimal.

### `~/.config/nono/pi-git-write.json` — git write allowlist

- **Path**: `~/.config/nono/pi-git-write.json` (per-machine; the session's bash and file tools cannot read or change it — the guards read it inside their own command sandboxes).
- **Who writes it**: you, by hand.
- **Schema**: `{"write": ["owner/repo", ...], "ghConfig": {"owner": "/absolute/path/.gh"}, "sshHosts": {"hostname": ["owner/repo", ...]}}`. Repos are lowercase `owner/repo`. `write` is GitHub. Each `ghConfig` folder must be named `.gh` and hold that owner's gh config (its token). `sshHosts` (optional) lists other SSH git hosts by their `ssh -G` hostname, never `github.com` or `ssh.github.com`; a listed host allows fetch from any repo and push to the listed repos (setup step 10.2.1).
- **Purpose**: the only repos agents may push to or write issues/PRs to; `gh-guard`/`ssh-guard` read it on every call. **Missing or invalid means no writes anywhere** (fail closed).

### `.pi/security/` — machine-wide security rules

- **Paths**: `.pi/security/` (tracked: 14 `.ts` files plus `bip39-english.txt`, `git-hooks/` and `gitignore-global`) → `~/.pi/agent/security/`.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo. A push refuses to run if `policy.ts` fails to load or the seed-phrase word list is missing or malformed.
- **Contents**:

| File | Role |
| --- | --- |
| `policy.ts` | The machine-wide rules as data: credential paths and extensions, protected branches, rm flags, command rules, secret regexes, the seed-phrase rule |
| `guard-core.ts` | Evaluator for the policy (runs on plain node; its one file read is the word list) |
| `bip39-english.txt` | The BIP39 English word list (2,048 words) the seed-phrase rule reads |
| `guard-cli.ts` | Claude hook CLI + git pre-commit scanner, both loading `policy.ts` |
| `docker-policy.ts`, `gh-policy.ts`, `ssh-policy.ts`, `glab-policy.ts` | Rule sets for the four command guards |
| `docker-guard-cli.ts`, `gh-guard-cli.ts`, `ssh-guard-cli.ts`, `glab-guard-cli.ts` | The allow-list checkers `bin/guard` starts |
| `guard-harness.ts` | Shared checker plumbing: caller stdio, the fd-6 verdict, refusals, running the real tool |
| `git-write-allowlist.ts` | Parser for `~/.config/nono/pi-git-write.json` |
| `check-install.ts` | Read-only install check (exit 0 = installed) |
| `git-hooks/dispatch` | Global `core.hooksPath` dispatcher: pre-commit runs the secret/.env scan, then hands over to the repo's own hooks |
| `gitignore-global` | Machine-wide git ignore: real `.env`/`.env.*` out of every repo, `.example/.sample/.template/.dist/.defaults/.vault` variants allowed |

- **What breaks**: nothing breaks Pi itself, but the pre-commit scan, the Claude hook, and the command guards only act after the one-time manual wiring (two `git config` commands and the Claude hook entries — [security-guard-repo-setup.md](security-guard-repo-setup.md), [sync-pi-config.md](../../scripts/sync-pi-config.md)).

### `.pi/patches/` — patches for installed packages

- **Paths**: `.pi/patches/<pkg>/*.patch` (tracked) → `~/.pi/agent/patches/<pkg>/`.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo. Each patch carries a `Reviewed-Version:` header naming the package version it was reviewed against.
- **Contents**: `@tintinweb/pi-subagents/{prompt-forwarding, spawn-role-model, workflow-gate-guard}.patch`; `pi-compact-tools/{diff-tint, thinking-color, working-row}.patch`; the `pi-claude-bridge` package's `forward-cache-metadata.patch` (forwards the catalog `promptCache` TTL and `cost` rates so the cache warmer can arm on bridge models; `/cost` then shows API-rate dollars) and `disable-user-hooks.patch` (sets `disableAllHooks: true` on the provider query, so Pi's guard is the only judge of a Pi call and a Claude hook refusal cannot end a bridge turn).
- **Where they land**: `<agentDir>/npm/node_modules/<pkg>`, the project's own `<project>/.pi/npm/node_modules/<pkg>`, and the release install `<agentDir>/install/releases/<version>/node_modules/<pkg>` that `pi` on PATH runs from. The release version comes from `<agentDir>/install/current-version` and is refused unless it matches `/^[0-9A-Za-z][0-9A-Za-z._+-]*$/`, so a tampered version file cannot walk out of the release folder.
- **Behavior**: at TUI start the runtime auto-applies clean patches onto the installed packages and notifies "restart Pi"; conflicts warn. On demand: `npm run pi:package-patches -- check|apply` (exit 0 applied or absent, 1 needed, 2 conflict; a conflict means run the `package-patches` skill). After `pi update`, a reinstall, or a sync, run `check`.
- **What breaks**: an unapplied patch silently reverts a UI or behavior tweak (e.g. `thinking-color`); a version drift conflicts and warns.

### `.pi/headroom/settings.json` — the noheadroom guard

- **Paths**: `.pi/headroom/settings.json` (tracked) → `~/.pi/agent/headroom/settings.json`.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: the sync. **Run `npm run pi:sync-global` before the first Pi session** on a machine.
- **Keys**: `{"autoStart": false}`.
- **Purpose**: noheadroom's `autoStart` defaults to `true`; if the Docker proxy on `127.0.0.1:8788` is down, it would spawn a native, orphaned `headroom proxy` that takes the port forever. This file turns that off so only the Docker container serves. A hand-written copy in the global dir is overwritten by the next push.
- **What breaks**: skipping the early sync risks the native-proxy port takeover ([noheadroom.README.md](../../noheadroom.README.md) section 4).

### `zentui.json` and the theme — per-machine UI

- **Paths**: `~/.pi/agent/zentui.json` and `~/.pi/agent/themes/` (per-machine, sync-excluded). Reference copies: [ui-config/zentui.json](ui-config/zentui.json) and [ui-config/my-dark.json](ui-config/my-dark.json).
- **Who writes it**: you, by hand or via the `/zentui` command (pi-zentui).
- **Keys (zentui.json)**: `components` — `editor` (`enabled`, `style`), `footer` (`style` `starship`, colors, format strings, compact settings, extension-status placements). The theme `my-dark.json` sets color `vars` (`cyan`, `blue`, `green`, `red`, …) and is selected by `"theme": "my-dark"` in settings.json.
- **What breaks**: nothing fatal — a missing theme falls back; wrong hex codes just look off. Change these with a reference first ([ui-customization.md](ui-customization.md)).

### PII HMAC key — `~/.local/state/pi-pii-redaction/hmac.key`

- **Path**: `~/.local/state/pi-pii-redaction/hmac.key`, per-machine. This is the secret that makes PII tags reversible.
- **Who writes it**: the `pii-redaction` package itself, on the first private session that redacts text — 32 random bytes, mode 0600, folder 0700 (`.pi/local-packages/pii-redaction.ts`). Creating it by hand is optional, to pre-create it: `mkdir -p ~/.local/state/pi-pii-redaction && head -c 32 /dev/urandom > ~/.local/state/pi-pii-redaction/hmac.key` — 32 raw bytes, **not** `openssl rand -hex 32`, which writes 64 bytes and fails the 32-byte check.
- **Purpose**: `pii-redaction` HMACs each redacted value into a `<pii:TYPE:tag>` so local file tools can restore the real value; MCP and subagents keep tags.
- **What breaks**: without a usable key the package withholds content (fail closed) until the key exists. Behavior and failure modes: [pii-redaction.md](pii-redaction.md).

### `.pi/agents/*.md` — subagent role definitions

- **Paths**: `.pi/agents/` (tracked) → `~/.pi/agent/agents/`. Custom agents must live in one of the two.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you, in the repo.
- **Frontmatter keys**: `description` (when the agent applies), `tools` (comma list, `ext:<name>` for extension tools), `exclude_extensions` (e.g. `builtin:mcp`), `skills` (`false` blocks skill loading), `prompt_mode` (`replace` or `append`), `display_name` (label shown in the UI), `color` (badge color: a named color or hex), `isolated` (`true` = no engineering prompts/extensions/skills), `model`, `thinking`.
- **This repo**: `generic-readonly` (read-only research/planning; prompt replaced), `generic-worker` (mutating implementation; prompt appended), and the role agents `research`, `review`, `implementation`, `adversarial`, `clarify` (prompt replaced; see the next bullets).
- **Role agents**: `research`, `review`, `implementation`, `adversarial`, `clarify` name no `model`/`thinking` — frontmatter would lock them. The model-roles guard fills them at spawn from the role of the same name, and the fill works for any agent type whose name equals a role, including a role only the local roles file defines. A named `model` must be one of that role's options. Workflow `agent()` and cross-extension RPC spawns skip the guard and inherit the parent model unless they pass `model`. A role whose file sets `systemPrompt` needs a definition that keeps the guards on: not `isolated`, `prompt_mode: replace` (not `append`), and an `extensions` list or absence that loads `subagent-rules-injection`; the model-roles guard refuses a spawn whose loaded definition would drop it.
- **Clarify**: `clarify` lists `read` and `ext:subagent-rules-injection` and nothing else, with `isolated: false` and a stub body — it reads untrusted user text with one tool. Any `ext:` entry turns a child's extension tools into an allowlist of the extensions it names; with none, every loaded extension's tools are in scope however short the built-in list is. The named extension registers no tool, so the agent can only read files. Every guard still loads: `isolated: false` in the file means a caller's `isolated: true` cannot switch them off. `exclude_extensions: builtin:mcp` keeps the MCP servers out of the child. Its role sets `systemPrompt: ~/.pi/agent/agents/role-prompts/clarify.md`, so at run time it gets only that file plus the code-owned safety block. The prompt file lives in `.pi/agents/role-prompts/` because a role prompt path must sit under an `agents` entry and the agent loader reads only top-level `*.md`. Until the global sync copies the file to `~/.pi/agent`, the guard refuses `clarify` spawns.
- **What breaks**: an agent file that would drop the skill-audit gate while skills load is refused before it lands; a `schedule` argument on an `Agent` call is refused outright.

### `.pi/SYSTEM.md`, `.pi/SUBAGENT.md`, and the `AGENTS.md` files

- **`.pi/SYSTEM.md`** (tracked, synced): the binding agent work contract every session loads. The sync also copies it to `~/.claude/CLAUDE.md` so Claude Code runs the same rules. Single origin: edit here only.
- **`.pi/SUBAGENT.md`** (tracked, synced): rules for spawned subagents; overrides SYSTEM.md where they conflict.
- **`AGENTS.md`** files: the repo root one (tracked, per-repo context), `.pi/AGENTS.md` (tracked but **excluded from sync** — it is project-local navigation), and nested ones like `.pi/extensions/AGENTS.md` (synced). Context files load regardless of project trust.

### `.tokensave/` — per-machine token-counter state

- **Path**: `.tokensave/` in the repo root (gitignored). Holds `config.json` (`version`, `root_dir`, `include`/`exclude` globs, `max_file_size`, `extract_docstrings`, `track_call_sites`, `git_ignore`, …), `tokensave.db`, and `branch-meta.json`.
- **Who writes it**: an external token-counting tool you run yourself. No repo code or doc reads it.
- **What breaks**: nothing in this stack depends on it.

### `.pi/local-packages/` — local Pi packages

- **Path**: `.pi/local-packages/` (tracked). Currently one entry: `pii-redaction.ts`.
- **Protected**: edits ask first ([Protected config](#protected-config)).
- **Who writes it**: you. Load one by adding `"./local-packages/<file>.ts"` to `globalPackages` in `.pi/settings.json`, then run the sync (`npm run pi:sync-global`); the entry resolves against the global agent dir. Local packages run before npm packages.
- **What breaks**: a local package that throws at load is skipped (and `sandbox-failsafe.ts` then blocks bash rather than let an unsandboxed bash through).

## Overlay configuration

An **overlay** is a private pi package — a repo holding the skills, agents and docs only you have — that pi loads in place, never copied into the public repo or into `~/.pi/agent`. Two files describe one: `overlay.json` inside the overlay, and the link that activates it. Example shape: `examples/personal-overlay/`.

### `overlay.json` — the overlay's own config

- **Path**: `overlay.json` at the overlay package's root. Optional: an overlay without it contributes its skills and agents and needs no pin.
- **Who writes it**: you, inside the overlay. An agent working in the overlay can edit it, which is why a link pins it (below).
- **Purpose**: the model roles, the theme and the named settings the overlay contributes while it is linked.
- **Keys** — a closed set; any other key rejects the whole file and names the key that failed:

| Key | Type | Rule |
| --- | --- | --- |
| `version` | number | must be `1` |
| `roles` | object | one entry per role name matching `[a-z][a-z0-9-]{0,31}`; each value passes the same role check the shared roles file applies, so every role needs a `claude-bridge/` model or alternative. A `description` is optional here — the shared file's mandatory-description rule does not reach an overlay layer |
| `settings` | object | only `theme` |
| `settings.theme` | string | a theme **name** from pi's catalogue, never a path: non-empty, no `/`, no `..`, no leading `.` |
| `piSettings` | object | only `mateRepo`, `dashboards`, `workflows` |
| `piSettings.mateRepo` | string | `~`-relative or absolute, resolving strictly inside the home |
| `piSettings.dashboards`, `piSettings.workflows` | string[] | names matching `[a-z][a-z0-9-]{0,31}` |

```json
{
  "version": 1,
  "roles": {
    "notes-writer": {
      "model": "iqRouter/grunt",
      "thinking": "high",
      "description": "Long-form notes in the user's own voice",
      "alternatives": [{ "model": "claude-bridge/claude-sonnet-5-5", "thinking": "high" }]
    }
  },
  "settings": { "theme": "dark" },
  "piSettings": { "mateRepo": "~/Projects/mate", "dashboards": ["work"], "workflows": ["daily"] }
}
```

- **What an overlay may NOT carry.** No MCP servers, no sandbox read grants, no model defaults (`defaultModel`, `defaultProvider`, `enabledModels`). An overlay adds skills, agents, roles, a theme and named values; it never widens what a session may run or read, and never changes which model a role runs. Those live in `~/.pi/agent/mcp.json` (per-server approval), `~/.config/nono/pi-local.json` (read grants) and your own settings and roles file.
- **The pin.** At link time `/overlay` writes `<agentDir>/skill-audit/linked/<sha256 of the overlay's real path>.overlay.json` holding `{"version": 1, "configSha256": "<sha256 of the validated overlay.json bytes>", "linkedAt": "<ISO-8601>"}`. One hash covers the whole file. At load: no pin file, or a pin whose hash differs from the file's current hash, means the config is ignored and reported — the overlay's skills and agents still load. The skill approvals stay where they are: `<agentDir>/skill-audit/linked/`.
- **One pin per folder, not per scope.** The same overlay may be linked globally and per project; both read the same `overlay.json`, so one pin serves both. `unlink` removes the pin only when no remaining link in either store names the path.
- **Merge order** for roles: the shared `.pi/model-roles.json`, then global overlays in `packages` order, then the project overlay, then your `~/.config/pi/model-roles.local.json` — the human's own file wins last. A layer that fails validation is dropped and reported; the layers under it still apply, so one bad private repo never takes away the shared baseline.
- **Theme.** Applied at session start only when your effective settings carry no `theme` of their own, and never persisted: `~/.pi/agent/settings.json` stays untouched, or one overlay's theme would apply in every repo.
- **`piSettings` is not `piSettings.json`.** The `piSettings` bag above is a set of named values inside `overlay.json` that an extension reads (`mateRepo`, `dashboards`, `workflows`). It has nothing to do with [`piSettings.json`](#pi-settingsjson--per-repo-memory-opt-in), the per-repo Hindsight memory opt-in at a repository's top folder. Same words, unrelated files. An extension that reads the bag must treat every value as untrusted input: the path is checked to sit inside the home at parse time, but the extension decides whether to act on it.
- **What breaks**: a file that cannot be parsed, is not a JSON object, or carries one forbidden key contributes nothing at all — the failure is reported with the key that failed, and the layers below it still apply.

### `projects.<path>.overlays` — the policy file's overlay links

- **Path**: `~/.config/pi/agent-policy.json`, inside a project entry. Per-machine and human-owned; the full schema, gauntlet and rules live in [gates-and-guards.md](gates-and-guards.md) ("Agent policy file").
- **Who writes it**: you by hand, or `/overlay link <path> --project` — the one command that writes this file.
- **Keys**: `overlays` is a list of overlay folders. Each entry is `~`-expanded and resolved to its real path, and the resolved path is what gets stored. An entry that is not a string, or a list that is not a list, invalidates the whole file. An entry whose folder does not exist, that lies inside the session's real cwd, inside any root the session can write, inside the agent dir, or inside a trust store is dropped with a reported problem — the project's other grants survive.
- **Purpose**: a project-scoped link. The overlay's skills become a trust root in that one repo, and its roles, theme and `piSettings` join the merge for sessions in it. A project key matches the cwd when the cwd is the key or lies inside it; a worktree created outside the repo folder does not match, and `/overlay list` shows which overlays are active.
- **A link never creates a project key.** `/overlay link --project` refuses when no key matches the cwd, and when two nested keys match, and prints the entry to add by hand.
- **It grants nothing else**: an overlay link grants no command and no edit path.

### `~/.config/pi/audit/git-worktree.jsonl` — the git-worktree audit log

- **Path**: `~/.config/pi/audit/git-worktree.jsonl` (per-machine), the same folder as the `run_outside_sandbox` audit; the test override `PI_RUN_OUTSIDE_AUDIT` moves it with that file.
- **Who writes it**: the `git_worktree` tool — one JSON object per line for every call that names a `repo` (a worktree create or remove in another checkout the human marked `"reachable": true` in the agent policy file): `v`, `at`, `kind`, `worker`, `cwd`, `repo`, `action`, `path`, `branch`, `decision` (`created`, `removed`, `failed` or `refused`) and, for a refusal, `code` and `reason`.
- **Fail closed**: an allowed call whose audit line cannot be written is refused before git runs; a refusal stays a refusal when its line cannot be written.
- **What breaks**: nothing until the first such call — the file is created then; you rotate it by hand.

## The landing config: `~/.config/pi/land-pr.json`

- **Path**: `~/.config/pi/land-pr.json` (per-machine). `PI_LAND_PR_CONFIG` overrides the path.
- **Who writes it**: you, by hand. It is human-owned and outside every repository, so a repository cannot give itself commands: a `landPr` key in a repo's own files has no effect.
- **Purpose**: the commands the `land_pr` tool runs after its merge approval — the config sync and the after-commands — plus the extra host-code paths. A repository without an entry lands with merge, fast-forward and cleanup only.
- **Schema** — strict; an unknown key or a wrong type refuses the file. Keyed by the main checkout folder (`~` allowed):

```json
{ "repos": { "<folder>": { "sync": { "dryRun": "<command>", "run": "<command>", "runWithDeletes": "<command>", "watch": "<folder>" }, "after": ["<command>"], "hostCode": ["<path>"] } } }
```

  `sync` needs all four strings; `after` and `hostCode` are optional. The sync's three commands are shell commands shown verbatim in the dialog; their reports come from the sync script's `--json` flag (one JSON object on stdout: `mode`, `dryRun`, `updated`, `deleted`, `directoriesRemoved`, `protectedChanges`; errors still exit 1 with the message on stderr). `watch` names the folder the sync mirrors (`.pi`); a PR file `<watch>/x` maps to the sync path `x`.
- **Example**: `examples/machine-config/land-pr.json`.
- **What breaks**: nothing until a landing — without the file, `land_pr` merges, fast-forwards and cleans up only.

## Other per-machine state (never synced)

| Path | What it is |
| --- | --- |
| `~/.pi/agent/sessions/` | Session transcripts |
| `~/.pi/agent/npm/` | Installed Pi packages (created by `pi install`; a fresh clone has no `.pi/npm` at all) |
| a linked local package's folder (anywhere you own, e.g. `~/Projects/my-overlay`) | A personal overlay: skills and agents loaded in place — `pi.skills` must name `./.pi/skills`, the one skill root a linked package adds (a real folder, not a symlink; a session in a parent folder of it sees none) — linked globally by a `packages` entry in `~/.pi/agent/settings.json` (`pi install <folder>`) or for one project by a `projects.<path>.overlays` entry in `~/.config/pi/agent-policy.json` (`/overlay link <folder> --project`); its skills verify against its ledger in the agent dir, `~/.pi/agent/skill-audit/linked/<sha256-of-its-real-path>.json`, and its `overlay.json` is pinned next to it as `<same id>.overlay.json` — [configuration.md](configuration.md) ("Overlay configuration"), [gates-and-guards.md](gates-and-guards.md) (Skill audit gate) |
| `~/.pi/agent/mcp-cache.json`, `models-store.json`, `mcp-project-approvals.json`, `mcp-auth.json`, `mcp.log`, `mcp-last-seen-version.json` | MCP and model-catalog runtime state |
| `~/.pi/agent/claude-bridge.json`, `claude-bridge-diag.log`, `claude-bridge/` | claude-bridge provider state |
| `~/.pi/agent/pi-cache-optimizer-stats.d/`, `compact-tools-notices/` | Package runtime state |
| `~/.pi/agent/sandbox-run/`, `sandbox.json` | Rendered per-session sandbox settings (a vanished session file blocks bash until restart) |
| `~/.pi/agent/crashes.json` | pi's own crash log, written by the runtime's uncaught-exception handler |
| `~/.claude/usage-bar/usage.json`, `zai.json`, `cache.d/` | Snapshots for the agent-usage-bar menu-bar app (mode 0600 in a 0700 folder; never a key) |
| `~/.claude/CLAUDE.md` | Copy of `.pi/SYSTEM.md` (written by the sync) |
| `~/.config/gh` | gh CLI config with its token — denied to the sandbox |
| `~/.config/glab-cli` | glab CLI config with its token — readable only inside the glab command sandbox (macOS) |
| `~/.claude/.credentials.json` | Claude Code login — denied to the sandbox |
| `~/.mcp-auth` (MCP OAuth token cache) | credential path in `policy.ts`: refused to every tool call, denied in human reach |
| `~/.codex/auth.json` (another coding CLI's login) | credential path in `policy.ts`: refused to every tool call, denied in human reach |
| `~/.claude.json` (Claude Code user config, can hold tokens) | credential path in `policy.ts`: refused to every tool call, denied in human reach |
| `.cmux/cmux.json` | cmux workspace command presets (tracked in git, never synced to `~/.pi/agent`; example copy in `examples/machine-config/repo/.cmux/cmux.json`; e.g. a "pi Team" preset that boots workers with `npm run agent -- --new-session --model iqRouter/grunt:medium`) |
| `graphify-out/graph.json` | The repo code graph; its presence arms the graphify-first guard (created by the `graphify` CLI) |
| `.pi/scratch/`, `.pi/logs/`, `.claude/` | Scratch, logs, local Claude settings (gitignored) |
| `.env` and `.env.*` | Real env files: unreadable in the sandbox (macOS seatbelt); on Linux move them under `~/.secrets/env/<project>/` via `scripts/server-env-relocate.sh`. `.example/.sample/.template/.dist/.defaults/.vault` variants are allowed |

## Environment variables

Every `process.env.X` the repo's own code reads or sets (`src/`, `scripts/`, `.pi/extensions/`, `.pi/local-packages/`, `.pi/security/`, `.pi/bin/`):

| Variable | Read/set where | Purpose | Default |
| --- | --- | --- | --- |
| `PI_CODING_AGENT_DIR` | `scripts/sync-pi-config.ts`, `lib/model-roles.ts`, `lib/extension-helpers.ts`, `lib/package-patches.ts`, `sandbox-failsafe.ts`, `read-boundary-guard.ts` | Override the agent directory | `~/.pi/agent` |
| `PI_NONO_PROFILE` | `lib/extension-helpers.ts` | Override the nono profile path | `.pi/nono/pi-bash.json` (repo or synced copy) |
| `PI_NONO_LOCAL` | `lib/extension-helpers.ts` | Override the human grants file path | `~/.config/nono/pi-local.json` |
| `PI_NICE` | `lower-priority.ts` | `0` disables the nice-10 priority lowering | unset (lowering on) |
| `TEST_WORKERS` | `lower-priority.ts` (set) | Set to `8` every session (8 of 16 cores, so several agents can test at once); the repo's test scripts use it | `8` |
| `PI_CACHE_RETENTION` | `lib/cache-clock.ts` | `long` selects the 60-minute Anthropic cache rule | unset (15/60 min per provider) |
| `SANDBOX_GRANTS` | `sandbox-bash.ts` (deleted at start) | Legacy hand-off from the removed srt tool; deleted so a child session can never inherit grants | — |
| `WB_WORKER` | `sandbox-bash.ts` | `1` marks the session as a worker (different socket set than a lead) | unset |
| `AGENT_USAGE_BAR_SNAPSHOT` | `lib/usage-bar.ts` | Override the usage-bar snapshot path | `<CLAUDE_CONFIG_DIR>/usage-bar/usage.json` |
| `CLAUDE_CONFIG_DIR` | `lib/usage-bar.ts` | Base dir for usage-bar snapshots | `~/.claude` |
| `CMUX_SURFACE_ID` | `cmux-status.ts`, `lib/extension-helpers.ts` | Marks a cmux pane; sidebar pill state key | unset (not in cmux) |
| `CMUX_CLI_SENTRY_DISABLED`, `CMUX_CLAUDE_HOOK_SENTRY_DISABLED` | read by the cmux CLI; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` stops the cmux CLI's Sentry error reports, which the app's telemetry switch does not cover | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `DO_NOT_TRACK` | read by Claude Code and other developer CLIs; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` is the cross-tool telemetry opt-out; Claude Code honours it, including on feature-flag fetching | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `DISABLE_TELEMETRY` | read by Claude Code; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` opts out of Claude Code usage analytics, and of feature-flag fetching | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `DISABLE_ERROR_REPORTING` | read by Claude Code; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` opts out of Claude Code error reporting (any value, `0` included) | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `HOMEBREW_NO_ANALYTICS` | read by Homebrew; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` keeps brew's analytics off; brew analytics are on by default unless this is set or `brew analytics off` was run | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `GRAPHIFY_QUERY_LOG_DISABLE` | read by graphify; set by `.pi/nono/pi-bash.json` (`set_vars`) and per machine in `~/.zshenv` | `1` forces graphify's local plaintext query log off, even if a later config turns it on | `1` in the sandbox; unset elsewhere until setup step 6.12 |
| `CMUX_SOCKET_PATH` | `lib/extension-helpers.ts` | Live cmux socket; part of the in-cmux check | unset |
| `CMUX_WORKSPACE_ID` | `cmux-status.ts`, `lib/cache-clock.ts` | Workspace tab pill; cache-clock pill mirror | unset |
| `CMUX_PI_HOOKS_DISABLED` | `notify.ts`, `tool-guards.ts`, `run-outside-sandbox.ts`, `cmux-orchestrate.ts`, `lib/sandbox-bash.ts`, `lib/cmux-escape.ts`, `lib/session-kind.ts` | `1` marks a cmux worker: silences desktop notifications, and the guards treat the session as unwatched (no `run_outside_sandbox` dialog — a delegation entry with `"subagents": true` or an agent approval covers it; `[CMUX-ESCAPE]` findings block instead of asking; `sandbox_grant` refuses; `cmux_orchestrate` allows only `signal` and `ping`) | unset |
| `PI_AGENT_SPAWNED` | set by `lib/cmux-orchestrate.ts` (first in every `pane` command) and `run-outside-sandbox.ts` (on every outside child); read by `lib/session-kind.ts`, `lib/cmux-escape.ts` | `1` marks a process an agent tool started: the session fails the human proof, shows no dialog, and command text naming the marker is refused by `pane` and `run_outside_sandbox` | unset |
| `PI_OUTSIDE_APPROVALS_DIR` | read by `lib/outside-approvals.ts` | Test-only override of the approval store folder (`~/.pi/agent/outside-approvals`); never widens anything; see [gates-and-guards.md](gates-and-guards.md) | unset |
| `PI_AGENT_POLICY` | read by `lib/agent-policy.ts` | Test-only override of the agent policy file path (`~/.config/pi/agent-policy.json`); the parsed policy's readers include the `git_worktree` `repo` check and the `cmux_orchestrate` pi-pane boot-cwd check; never widens anything; see [gates-and-guards.md](gates-and-guards.md) | unset |
| `PI_LAND_PR_CONFIG` | read by `land-pr.ts` | Override the landing config file path (`~/.config/pi/land-pr.json`) | `~/.config/pi/land-pr.json` |
| `PI_LAND_PR_TIMEOUT_MS` | read by `land-pr.ts` | Test-only: the per-command timeout for `gh` and `git` calls, accepted only below the production default; never set it outside tests | unset (120 s) |
| `CMUX_PI_LEAD` | `cmux-orchestrate.ts` | `1` marks a handsoff lead: set by the `boot` verb with `lead: true` next to `CMUX_PI_HOOKS_DISABLED=1`, it keeps the spawn verbs of `cmux_orchestrate` for that session; the workers the lead boots do not carry it | unset |
| `CMUX_PI_ROLE` | `lib/cmux-orchestrate.ts` (writes it on the boot line), `cmux-status.ts` (reads it), `subagent-rules-injection.ts` (reads it) | set by `cmux_orchestrate` `boot` with `modelRole` on a `pi` pane; names the role in the worker's tab title (`<role> · <subject>`) and, when the role has its own `systemPrompt`, selects that prompt for the worker. No permission, model or tool decision reads it, and a value that is not a well-formed role name is ignored | unset |
| `WT_DEPS_DISABLE` | `wt-deps.ts` | `1` disables worktree node_modules linking | unset |
| `WT_DEPS_BIN` | `wt-deps.ts` | Override the wt-deps binary path | `~/.local/bin/wt-deps` |
| `WT_DEPS_HOOK_TIMEOUT_MS` | read by `wt-deps.ts` | Test-only: shortens the hook's kill timeout so the timeout test runs in under a second; a value that is not an integer in 1..20000 keeps the default, so it can never lengthen the wait | unset (20000) |
| `HINDSIGHT_OPT_IN_ONLY` | set by `hindsight-repo.ts` | Scopes the runtime to opted-in repos | `true` in an opted-in repo |
| `HINDSIGHT_OPT_IN_PATHS` | set by `hindsight-repo.ts` | The repo root the runtime may touch | the repo root |
| `HINDSIGHT_BANK_ID` | set by `hindsight-repo.ts` | The per-repo bank id | `coding-agent::<folder>-<8 hex>` |
| `HINDSIGHT_API_URL` | set by `hindsight-repo.ts` | Memory server URL | `http://127.0.0.1:8888` |
| `HINDSIGHT_SERVER_MODE` | set by `hindsight-repo.ts` | Server mode | `self-hosted` |
| `HINDSIGHT_PAGE_REFRESH_EVERY_TURNS` | set by `hindsight-repo.ts` | Turns between page roster refreshes; a human-set value wins | `10` |
| `HINDSIGHT_PAGE_SEARCH_LIMIT` | set by `hindsight-repo.ts` | Page-search hit limit; a human-set value or `~/.hindsight/coding-agent.json` wins | `3` |
| `HINDSIGHT_REFLECT_BUDGET` | set by `hindsight-repo.ts` | Reflect (deep search) budget; a human-set value or `~/.hindsight/coding-agent.json` wins | `mid` |
| `PI_GUARD_STDIO_MOVED` | set by `bin/guard` (all four tools); read by the security CLIs | Tells the checker its stdio moved to fd 3-5 | unset |
| `PI_GUARD_CWD` | set by `bin/guard` for gh; read by `gh-guard-cli.ts` | Hands the caller's cwd to the checker (it starts in `/`) | unset |
| `SMOKE_EXPECT_DRIFT` | read by `scripts/smoke.ts` (`npm run smoke -- --expect-drift`) | `1` downgrades extension-copy drift to a warning; see [gates-and-guards.md](gates-and-guards.md) | unset |
| `PI_DELEGATIONS_DIR` | read by `run-outside-sandbox.ts` | Test-only override of the delegation folder (`~/.config/pi/delegations`); never widens anything; see [gates-and-guards.md](gates-and-guards.md) | unset |
| `PI_RUN_OUTSIDE_AUDIT` | read by `run-outside-sandbox.ts` and `auditFile()` in `lib/delegations.ts`; `lib/git-worktree.ts` places the git-worktree audit beside the file that function names | Test-only override of the audit file path (`~/.config/pi/audit/run-outside-sandbox.jsonl`); it moves the git-worktree audit file (`~/.config/pi/audit/git-worktree.jsonl`) with it; see [gates-and-guards.md](gates-and-guards.md) | unset |
| `TMPDIR` | `lib/graphify-first.ts`, tool guards, write boundary | Temp-dir detection for allowed scratch writes | system temp |
| `HOME` | `lib/extension-helpers.ts`, bin shims | Path resolution | — |
| `PATH` | `sandbox-bash.ts` (git/nono discovery) | Binary discovery | — |

Variables that live outside repo code (shell scripts, compose files, packages):

| Variable | Where | Purpose |
| --- | --- | --- |
| `HINDSIGHT_LLM_BASE_URL`, `HINDSIGHT_LLM_API_KEY`, `HINDSIGHT_API_TOKEN` | `scripts/hindsight-up.sh` exports them from `~/.pi/agent/models.json` and `~/.hindsight/coding-agent.json`; compose refuses to start without them | Hindsight server LLM backend and API token |
| `HEADROOM_HOST` | `headroom-compose.yml` | Must be `0.0.0.0` inside the container so the published `127.0.0.1:8788` port reaches the proxy |
| `PI_CODER_REPO` | zsh wrappers in the README | Where this repo is cloned |
| `PI_REAL_BIN` | `scripts/shell/pi-update.zsh` | Real pi binary for the `piupdate` wrapper |
| `PI_HEADROOM_ALLOW_REMOTE` | noheadroom package | `1` allows a non-loopback proxy URL (off by default) |
| `SANDBOX_RUNTIME`, `NONO_CAP_FILE` | set by the sandbox extension and nono | Session sandbox markers |

