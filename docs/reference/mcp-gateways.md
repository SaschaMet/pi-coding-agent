# Shared Docker MCP gateways

## Why

Pi's `.pi/mcp.json` used to start `docker mcp gateway run --profile <x>` over stdio for every session and subagent. Each launch costs a gateway process plus a `docker-mcp` child, and the `sandbox` profile also starts an `mcp/node-code-sandbox` container. On 2026-11-30 that was ~36 gateway processes and a load of ~70 on 16 cores.

## What runs now

One long-lived gateway per profile, on localhost only, started by launchd (`KeepAlive`):

| Profile | Port | mcp.json server |
|---|---|---|
| context7 | 8812 | `MCP_DOCKER_CONTEXT7` |
| fetch_web_search | 8813 | `MCP_DOCKER_FETCH_WEB_SEARCH` |

- Command: `docker mcp gateway run --profile <p> --transport streaming --host 127.0.0.1 --port <n>` (wrapper: `scripts/mcp-gateway-run.sh`). Pi supports streamable HTTP only, not SSE, so `streaming` is the transport.
- Auth: the gateway requires a bearer token on HTTP (`MCP_GATEWAY_AUTH_TOKEN`). The token lives in `~/.config/pi-mcp-gateway/token` (0600), is created by the installer, and is passed by environment, never argv. `mcp.json` reads it with `"Authorization": "!echo Bearer $(cat ~/.config/pi-mcp-gateway/token)"`.
- Playwright (disabled) stays a per-session stdio entry. The `atlassian` server (Atlassian Jira and Confluence: remote URL `https://mcp.atlassian.com/v2/mcp?tools=all`, OAuth dynamic client registration) no longer ships in `.pi/mcp.json`; a user who needs it adds their own entry to `~/.pi/agent/mcp.json` — a push keeps a server only that file names, and the user's entry wins on a name clash. The sandbox server was removed from `.pi/mcp.json` on 2026-12-01 (see below).

## Prerequisites (Docker Desktop MCP Toolkit)

`docker mcp gateway run` belongs to Docker Desktop's MCP Toolkit. A fresh Mac needs Docker Desktop with the MCP Toolkit installed (so the `docker mcp` command exists) and the two profiles — `context7`, `fetch_web_search` — present in Docker's MCP configuration. `scripts/mcp-gateways-install.sh` writes the token and the launchd plists; it never creates the profiles. Create the profiles in a normal terminal (the docker guard refuses `docker mcp` inside Pi's sandbox) with `docker mcp profile create` (flags: `docker mcp profile create --help`), or in Docker Desktop → MCP Toolkit. `docker mcp profile list` must show the IDs `context7` and `fetch_web_search`.

## Install (human step: writes `~/Library/LaunchAgents`, which the sandbox blocks)

```sh
scripts/mcp-gateways-install.sh --dry-run   # review
scripts/mcp-gateways-install.sh             # token + plists + launchctl bootstrap
npm run pi:sync-global -- --dry-run         # review "Would delete"
npm run pi:sync-global                      # then /reload in Pi
```

Logs: `~/Library/Logs/pi-mcp-gateway/<profile>.log`. Check: `launchctl print gui/$(id -u)/com.pi.mcp-gateway.context7`, `pgrep -fl "mcp gateway" | wc -l`.

## Sandbox (removed)

Removed from `.pi/mcp.json` on 2026-12-01: nono guards host commands, nothing in the repo called `run_js`/`sandbox_exec`, and every enabled session spawned its own gateway pair that held dead daemon connections after Docker restarts. Historical note: it was never shared because `run_js` needs stateful containers addressed by `container_id` from `sandbox_initialize`.

## Revert

Restore the stdio form of each shared server in `.pi/mcp.json` (`"command": "docker", "args": ["mcp","gateway","run","--profile","<p>"]`, no `url`/`headers`), sync, then `scripts/mcp-gateways-install.sh --uninstall`.

## Cleanup of old processes

Gateways of live Pi sessions exit when those sessions end. Orphans (parent gone) can be killed; leftover `mcp/node-code-sandbox` containers that no live gateway owns can be removed with `docker rm -f`. Claude Desktop starts its own `fetch_web_search` gateways; they are separate.
