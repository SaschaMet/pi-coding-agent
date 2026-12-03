# Personal overlay example

A personal overlay is a small private repo that holds the skills and agents only you use. The public `pi-coding-agent` repo ships to colleagues; the overlay never does. Pi loads it in place as a local package, so nothing is copied into the public repo or into `~/.pi/agent`.

Copy this folder to a new location outside the public repo (for example `~/Projects/pi-personal`), run `git init`, and push it to a **private** remote. Keep it out of the temp folders and `~/.pi-sandbox`: the skill-audit gate refuses a linked folder the session can write, because its ledger would be forgeable.

## Layout

```text
pi-personal/
  package.json            pi manifest: which folders hold skills and agents
  .gitignore
  leak-terms.example.txt  copy to leak-terms.txt and list the terms to keep out of the public repo
  .pi/
    skills/<name>/SKILL.md    one folder per skill
    agents/<name>.md          one file per agent
    skill-audit/ledger.json   created by /skill-import; the approval list for this overlay
```

`package.json` names the two folders under `pi`:

```json
"pi": { "skills": ["./.pi/skills"], "subagents": ["./.pi/agents"] }
```

## Link it

```bash
pi install ~/Projects/pi-personal
```

Run it in a normal terminal: it writes `~/.pi/agent/settings.json`, which Pi's sandbox cannot write. This adds the folder to `packages` in `~/.pi/agent/settings.json`. Only that global file links an overlay: a folder named in a project's `.pi/settings.json` is not trusted. Restart pi in any project and the overlay's skills and agents are listed.

Use the real pi binary (`$(npm prefix -g)/bin/pi`) when your shell has a `pi` shim.

## Audit a skill

Pi hides every skill a human has not approved. Start a session **inside the overlay folder** and re-audit each skill by name:

```text
/skill-import --reaudit <name>
```

Review the verdict and approve. The approval is written to `.pi/skill-audit/ledger.json` in the overlay and is valid from every other project. Any later edit to the skill folder removes the approval until you audit it again.

`--reaudit` runs only inside the repo named in `~/.pi/agent/skill-import.json`: while that names the public repo, the command refuses here. Point it at the overlay to audit (the command expects an `.pi/skill-library` folder to exist — an empty one is fine), then point it back. The skill-audit gate itself trusts the overlay's ledger from every project either way.

## Unlink it

```bash
pi remove ~/Projects/pi-personal
```

Restart pi. The overlay's skills and agents disappear; nothing else changes.

## Keep personal terms out of the public repo

List the terms in `leak-terms.txt` (one per line, see `leak-terms.example.txt`) and export the path in your shell profile:

```bash
export PI_PERSONAL_TERMS=~/Projects/pi-personal/leak-terms.txt
```

`npm test` in the public repo then fails when a tracked file contains one of them, and names the file and line. Without the variable the test is skipped.

## Never put these in the overlay

- API keys, tokens, passwords, or any other credential. Keep them in the keychain or in `~/.config/`.
- A copy of a public skill you did not change. Link the public one instead.

## Tests

`npm test` runs `vitest run`. Add `vitest` as a dev dependency when you write your first test:

```bash
npm install --save-dev vitest
```
