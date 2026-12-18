# Personal overlay example

A personal overlay is a small private repo that holds the skills, agents and docs only you use. The public `pi-coding-agent` repo ships to colleagues; the overlay never does. Pi loads it in place as a local package, so nothing is copied into the public repo or into `~/.pi/agent`.

Copy this folder to a new location outside the public repo (for example `~/Projects/my-overlay`), run `git init`, and push it to a **private** remote. Keep it out of the temp folders and `~/.pi-sandbox`: the skill-audit gate refuses a linked folder the session can write, because its skill files could be swapped after the gate verifies them.

## Layout

```text
my-overlay/
  package.json            pi manifest: `pi.skills` must name `./.pi/skills`
  overlay.json            optional: the roles, theme and named settings the overlay contributes
  .gitignore
  leak-terms.example.txt  copy to leak-terms.txt and list the terms to keep out of the public repo
  .pi/
    skills/<name>/SKILL.md    one folder per skill
    agents/<name>.md          one file per agent
```

The example ships one of each: `.pi/skills/example-skill/` and `.pi/agents/example-agent.md` — rename or replace them. A `SKILL.md` starts with a `---` frontmatter block: `name` (must equal the folder name) and `description` (when the skill applies). Agent files take pi's agent frontmatter (`description`, `tools`, `prompt_mode`, ...).

`package.json` is a complete manifest:

```json
{
  "name": "my-overlay",
  "version": "0.1.0",
  "private": true,
  "pi": { "skills": ["./.pi/skills"], "subagents": ["./.pi/agents"] }
}
```

For skills, only `./.pi/skills` counts: a linked package adds exactly that one skill root, and the folder must be a real folder, not a symlink. Other skill entries and a top-level `skills/` folder are ignored. `pi.subagents` loads the agents folder as before.

## Link it

Two routes, two scopes. Pick the one you mean — a link that guesses its scope writes a file you did not choose.

### One project — `/overlay`, inside pi

Start a pi session inside the repo that should see the overlay:

```text
/overlay link ~/Projects/my-overlay --project
```

This adds one entry under that repo's project key in `~/.config/pi/agent-policy.json` — a file only you can edit — and pins the overlay's config. The project key must already exist: a project key grants the repo unsandboxed commands, so a link command never creates one. Restart pi and the overlay's skills and agents load in that repo and nowhere else. `/overlay list` shows the links, whether each config is valid and pinned, and the merged roles, theme and named settings; `/overlay unlink ~/Projects/my-overlay --project` removes the entry.

The command is human-only. A subagent, a cmux worker or a session with no UI is refused and prints the policy-file edit to make by hand.

### Every project — `pi install`, in a terminal

```bash
pi install ~/Projects/my-overlay
```

Run it in a normal terminal: it writes `~/.pi/agent/settings.json`, which Pi's sandbox cannot write. This adds the folder to `packages` in `~/.pi/agent/settings.json`. Only these two files link an overlay: `packages` in `~/.pi/agent/settings.json` (global) and `projects.<path>.overlays` in `~/.config/pi/agent-policy.json` (one project). A folder named in a project's `.pi/settings.json` is not trusted. Restart pi and the overlay's skills and agents are listed — except from a parent folder of the overlay: a linked package strictly below the session's working directory adds no root (bash in a parent folder could swap the whole package). A session inside the overlay or in a sibling project sees them.

`/overlay link ~/Projects/my-overlay --global` does not write that file: it validates the path, pins the config and prints `pi install ~/Projects/my-overlay` for you to run. Pi holds the global settings in memory and rewrites the file on every settings change, so a link written from inside a running session can be dropped by the next flush.

Use the real pi binary (`~/.local/bin/pi`) when your shell has a `pi` shim.

## Audit a skill

Pi hides every skill a human has not approved. Start a session **inside the overlay folder** and re-audit each skill by name, or audit all of them at once:

```text
/skill-import --reaudit <name>
/skill-import --audit-all
```

Review the verdict and approve. The approval is written to `~/.pi/agent/skill-audit/linked/<sha256-of-the-overlay's-real-path>.json` in the agent dir, not in the overlay, and is valid from every other project. Any later edit to the skill folder removes the approval until you audit it again.

The session in the overlay folder audits in place: no `skill-import.json` change and no `.pi/skill-library` folder is needed. From any other folder a re-audit of an overlay skill is refused and the message names the overlay folder; `--audit-all` there skips the overlay's skills. The skill-audit gate itself verifies the overlay's skills against that agent-dir ledger from every project either way.

## Unlink it

```bash
pi remove ~/Projects/my-overlay
```

For a project link, run `/overlay unlink ~/Projects/my-overlay --project` instead. Restart pi. The overlay's skills and agents disappear; nothing else changes. A pin is removed only when no remaining link in either store names the folder — otherwise a project unlink would disable the config a global link still reads.

## What the overlay can carry

`overlay.json` at the overlay's root is optional. The example ships `overlay.json.example`; copy it to `overlay.json` and edit. Its keys are a closed set — any other key rejects the whole file, naming the key that failed:

```json
{
  "version": 1,
  "roles": {
    "notes-writer": {
      "model": "zai/glm-5.3",
      "thinking": "high",
      "description": "Long-form notes in the user's own voice",
      "alternatives": [{ "model": "claude-bridge/claude-sonnet-5-5", "thinking": "high" }]
    }
  },
  "settings": { "theme": "dark" },
  "piSettings": { "mateRepo": "~/Projects/mate", "dashboards": ["work"], "workflows": ["daily"] }
}
```

- `roles` — model roles for this overlay only. Every role needs a `claude-bridge/` model or alternative, so it can run in a Claude Code session; a `description` is optional here. Roles merge over the shared roles file and under your own `~/.config/pi/model-roles.local.json`, which wins last.
- `settings.theme` — a theme **name** from pi's catalogue, never a path. It applies only when your own settings carry no theme, and it is never written back to `~/.pi/agent/settings.json`.
- `piSettings` — named values your own extensions read: `mateRepo`, `dashboards`, `workflows`. It has nothing to do with `piSettings.json`, the per-repo memory opt-in at a repository's top folder.

An agent working inside the overlay can edit this file, so a link pins it: `/overlay` writes the sha256 of the validated file into `~/.pi/agent/skill-audit/linked/` at link time. Edit it and the config stops applying until you link again — `/overlay list` names the mismatch.

## Keep personal terms out of the public repo

List the terms in `leak-terms.txt` (one per line, see `leak-terms.example.txt`) and export the path in your shell profile:

```bash
export PI_PERSONAL_TERMS=~/Projects/my-overlay/leak-terms.txt
```

`npm test` in the public repo then fails when a tracked file's name or content contains one of them, and names the file (with the line, for a content hit). Without the variable the test is skipped.

## Never put these in the overlay

- API keys, tokens, passwords, or any other credential. Keep them in the keychain or in `~/.config/`.
- A copy of a public skill you did not change. Link the public one instead.
- MCP servers. Pi would spawn a process for them, and the approval for that lives per server in `~/.pi/agent/mcp.json`.
- Sandbox read grants. Those live in `~/.config/nono/pi-local.json`, and an overlay must not widen what an agent may read.
- Model defaults (`defaultModel`, `defaultProvider`, `enabledModels`). Which model a role runs is a cost decision you make in your settings and roles file, not a package feature.

## Tests

`npm test` runs `vitest run`. Add `vitest` as a dev dependency when you write your first test:

```bash
npm install --save-dev vitest
```
