# Plannotator — local review surface for plans, diffs, and documents

Plannotator is a browser-based review layer for Pi. When the agent proposes a plan, a diff, or a message, a local server opens a review page in your browser; you annotate, approve, or deny, and the decision comes back to the session as its next turn. Upstream: <https://github.com/backnotprop/plannotator>.

## Install state on this machine

- Installed 2026-12-07 as a Pi package, v0.29.23: `~/.local/bin/pi install npm:@plannotator/pi-extension` (run outside the sandbox — it writes `~/.pi/agent`, which sandboxed bash cannot).
- Registered in `~/.pi/agent/settings.json` under `packages`. The entry is global-only; `npm run pi:sync-global` merges `packages` and keeps target-only entries, so a push does not wipe it.
- The `plannotator` CLI binary is **not** installed — only the Pi extension. Everything below works without the CLI.
- The shared config `~/.plannotator/config.json` was created 2026-12-08 holding `{ "agentTool": true, "share": "disabled" }`, mode `600`. Two reasons it exists: the Pi host default for `agentTool` is `false`, so the agent tool is never registered without it; and the extension never creates the data dir on first run, because the CLI is not installed. See Config and Privacy below.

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
- **Privacy:** a review itself is local — the browser talks to a `localhost` server and the decision comes back to the session as a message naming the review's `pn-` id. The **Share** tab is a separate route that can put a document off the machine, and it is **on by default**: `resolveSharingEnabled` (`generated/config.ts:3258`) resolves `PLANNOTATOR_SHARE` → `config.share` → `true`. Two hosts are involved, both read out of the browser bundle: `https://share.plannotator.ai` serves the short-link page, with the document in the URL fragment that browsers do not send to a server; and `https://plannotator-paste.plannotator.workers.dev`, a Cloudflare Worker, is what the short-link route uploads to. That route encrypts in the browser and sends only the ciphertext, with the decryption key in the URL fragment — verified by reading the bundle, not from a doc. Whether the paste expires is **unverified**: no TTL appears in the bundle.

  **This machine has sharing off** since 2026-12-08: `~/.plannotator/config.json` holds `{ "agentTool": true, "share": "disabled" }`. Prefer that file to `PLANNOTATOR_SHARE=disabled`, because an env var inherits into child processes. A setting change reaches the next review you open, not one already open.

## Config

Two config files feed different keys. Mixing them up is the easiest way to conclude that a setting does nothing.

**The Pi layering** — three layers, later wins: the package's built-in `plannotator.json`, then `~/.pi/agent/plannotator.json`, then `<cwd>/.pi/plannotator.json`. It feeds the prompt variables, the execution mode, and the per-phase model, thinking, tools and instruction templates. Full option reference in the upstream `apps/pi-extension/README.md`.

**The shared config** — one file, `~/.plannotator/config.json`, with the machine state in `state.json` beside it. The extension reads it through `loadConfig` in `generated/config.ts`, which resolves the data dir per call: `$PLANNOTATOR_DATA_DIR`, then an existing `~/.plannotator`, then `$XDG_DATA_HOME/plannotator`, then `~/.plannotator`. The keys that decide whether the agent tool exists live here, not in the Pi layering:

| Key | What it does | Default on Pi |
| --- | --- | --- |
| `agentTool` | Registers the `plannotator` agent tool. `false` keeps it out of the tool list; the slash commands are unaffected either way. | **`false`** (`AGENT_TOOL_DEFAULTS`, `generated/config.ts:2535`) |
| `PLANNOTATOR_AGENT_TOOL` (env) | Overrides `agentTool` in both directions. Inherits into child processes, so prefer the file. | unset |

The extension imports both modules and uses each for its own keys: `loadPlannotatorConfig` from `config.ts` for prompts and phases (`index.ts:28`), `loadConfig` from `generated/config.ts` for the agent tool and the review builders (`index.ts:35`). The decision line is `index.ts:459`, `resolveAgentTool(loadConfig(), process.env, piHost)`.

Three consequences, each verified on 2026-12-08:

- **The flag is read once per extension instance**, and an instance is created per session and per `/reload` (`index.ts:453-459`). A change reaches the next instance, never the running one.
- **Registration and activation are separate events.** `pi.registerTool` runs when the flag is true, but the tool registers `defaultActive: false` and is activated only by `settleAgentToolActivation`, whose single caller is `pi.on("session_start", …)` (`index.ts:540`). `/reload` re-instantiates and so registers the tool, but does not fire `session_start`. After a `/reload`, enable it with `/tools`; a fresh session activates it by itself.
- **Sandboxed bash cannot read `~/.plannotator`** — the nono profile grants no read there — and `loadSettings` swallows the `EPERM` into `{}`. So checking the config from bash prints `agentTool: undefined` and a false `false`. The Pi process is not sandboxed and reads the file fine. Verify outside the sandbox, or read the file directly.

## Update and uninstall

- Update: `~/.local/bin/pi update --extensions` (a plain `pi update` skips it). After any package change, run `npm run pi:package-patches -- check` (AGENTS.md).
- Uninstall: `~/.local/bin/pi remove npm:@plannotator/pi-extension`.

## Docker (not installed here)

Upstream ships no Dockerfile. The supported container pattern is remote mode: run Pi inside the container, set `PLANNOTATOR_REMOTE=1` and a fixed `PLANNOTATOR_PORT`, publish the port, and open `http://localhost:<port>` in the host browser. Remote mode turns off "Ask this session" and live-app annotation.

## For agents

Prefer Plannotator for plan review, code review, and annotating plans, diffs, and messages: use plan mode and the `/plannotator-*` commands instead of asking for approval in plain chat. The bundled `plannotator` skill (CLI reference) stays unloaded until audited, and the CLI itself is not installed — use the extension's commands and tools only.

- **Grill brief (browser mode of `$grill-me`):** `annotate` with `target` set to `[grill-summary-<row>.md, spec-<name>.md]` in that order and `gate: true`. A bare Approve accepts every recommended answer, every default change and simplification, and is the sign-off. Comments are overrides: apply them, show each override's diff, re-open once for the final Approve. Never edit the dossier while its review is open.