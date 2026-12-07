# Plannotator — local review surface for plans, diffs, and documents

Plannotator is a browser-based review layer for Pi. When the agent proposes a plan, a diff, or a message, a local server opens a review page in your browser; you annotate, approve, or deny, and the decision comes back to the session as its next turn. Upstream: <https://github.com/backnotprop/plannotator>.

## Install state on this machine

- Installed 2026-12-07 as a Pi package, v0.29.23: `~/.local/bin/pi install npm:@plannotator/pi-extension` (run outside the sandbox — it writes `~/.pi/agent`, which sandboxed bash cannot).
- Registered in `~/.pi/agent/settings.json` under `packages`. The entry is global-only; `npm run pi:sync-global` merges `packages` and keeps target-only entries, so a push does not wipe it.
- The `plannotator` CLI binary is **not** installed — only the Pi extension. Everything below works without the CLI.

## Usage

| Command | What it does |
| --- | --- |
| `pi --plan` | Start a session in plan mode: the agent explores, writes a plan, and the review opens in the browser. |
| `/plannotator-plan-mode` (Ctrl+Alt+P) | Toggle plan mode mid-session. |
| `/plannotator-review` | Review uncommitted changes; accepts a GitHub PR or GitLab MR URL as argument. |
| `/plannotator-annotate <file\|folder\|url>` | Annotate a document, folder, or URL; `--render-html` renders HTML as-is. |
| `/plannotator-last` | Annotate the agent's last message. |

In plan mode the agent is restricted: destructive commands are blocked and writes are limited to the plan file. Submitting a plan opens the review and returns at once — the decision arrives later as a new message, so you can keep chatting while the review is open. Approve, deny with annotations, or approve with notes.

## Fit with this repo's guards

- **Sandbox (nono):** no conflict. Plannotator's plan-mode restrictions act inside the Pi session; the nono sandbox stays on for bash.
- **Skill-audit gate:** the package bundles two skills (`plannotator`, `diagram`), but its manifest declares `pi.extensions` and not `pi.skills`, so the gate does not treat the package's `skills/` dir as an audited root: `/skill-import --reaudit plannotator` refuses with "no installed skill named \"plannotator\" found in any skill root". The extension offers them dynamically instead (`bundled-skill.ts`, `resources_discover`), which the audit roots do not see. Fix (done 2026-12-07): the two skill folders are copied to `~/.agents/skills/` — an audited, auto-discovered root, the same place Plannotator's own CLI installer writes its copy — and audited there (`/skill-import --reaudit plannotator` / `--reaudit diagram`; both landed as REVIEW verdicts). The dynamic provider steps aside once another copy of the same name is loaded, so there is no duplicate. Plan mode, the slash commands, and the browser review are extension code and unaffected by the gate either way.
- **Privacy:** reviews are local. Share links upload an encrypted, expiring copy of the document; turn sharing off entirely with `PLANNOTATOR_SHARE=disabled` (env) or `{ "share": "disabled" }` in `~/.plannotator/config.json`.

## Config

Three layers, later wins: the package's built-in `plannotator.json`, then `~/.pi/agent/plannotator.json`, then `<cwd>/.pi/plannotator.json`. Per-phase model, thinking, tools, and instruction templates are configured there; full option reference in the upstream `apps/pi-extension/README.md`.

## Update and uninstall

- Update: `~/.local/bin/pi update --extensions` (a plain `pi update` skips it). After any package change, run `npm run pi:package-patches -- check` (AGENTS.md).
- Uninstall: `~/.local/bin/pi remove npm:@plannotator/pi-extension`.

## Docker (not installed here)

Upstream ships no Dockerfile. The supported container pattern is remote mode: run Pi inside the container, set `PLANNOTATOR_REMOTE=1` and a fixed `PLANNOTATOR_PORT`, publish the port, and open `http://localhost:<port>` in the host browser. Remote mode turns off "Ask this session" and live-app annotation.

## For agents

Prefer Plannotator for plan review, code review, and annotating plans, diffs, and messages: use plan mode and the `/plannotator-*` commands instead of asking for approval in plain chat. The bundled `plannotator` skill (CLI reference) stays unloaded until audited, and the CLI itself is not installed — use the extension's commands and tools only.