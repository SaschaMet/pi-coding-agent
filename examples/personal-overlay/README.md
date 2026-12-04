# Personal overlay example

A personal overlay is a small private repo that holds the skills and agents only you use. The public `pi-coding-agent` repo ships to colleagues; the overlay never does. Pi loads it in place as a local package, so nothing is copied into the public repo or into `~/.pi/agent`.

Copy this folder to a new location outside the public repo (for example `~/Projects/my-overlay`), run `git init`, and push it to a **private** remote. Keep it out of the temp folders and `~/.pi-sandbox`: the skill-audit gate refuses a linked folder the session can write, because its skill files could be swapped after the gate verifies them.

## Layout

```text
my-overlay/
  package.json            pi manifest: `pi.skills` must name `./.pi/skills`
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

```bash
pi install ~/Projects/my-overlay
```

Run it in a normal terminal: it writes `~/.pi/agent/settings.json`, which Pi's sandbox cannot write. This adds the folder to `packages` in `~/.pi/agent/settings.json`. Only that global file links an overlay: a folder named in a project's `.pi/settings.json` is not trusted. Restart pi and the overlay's skills and agents are listed — except from a parent folder of the overlay: a linked package strictly below the session's working directory adds no root (bash in a parent folder could swap the whole package). A session inside the overlay or in a sibling project sees them.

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

Restart pi. The overlay's skills and agents disappear; nothing else changes.

## Keep personal terms out of the public repo

List the terms in `leak-terms.txt` (one per line, see `leak-terms.example.txt`) and export the path in your shell profile:

```bash
export PI_PERSONAL_TERMS=~/Projects/my-overlay/leak-terms.txt
```

`npm test` in the public repo then fails when a tracked file's name or content contains one of them, and names the file (with the line, for a content hit). Without the variable the test is skipped.

## Never put these in the overlay

- API keys, tokens, passwords, or any other credential. Keep them in the keychain or in `~/.config/`.
- A copy of a public skill you did not change. Link the public one instead.

## Tests

`npm test` runs `vitest run`. Add `vitest` as a dev dependency when you write your first test:

```bash
npm install --save-dev vitest
```
