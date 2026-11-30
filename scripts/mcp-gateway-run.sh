#!/usr/bin/env bash
#
# mcp-gateway-run.sh — launchd entry point: run ONE long-lived Docker MCP gateway
# for a profile on a localhost port (streamable HTTP), shared by every Pi session.
#
# The bearer token comes from a 0600 file and is passed to the gateway through
# MCP_GATEWAY_AUTH_TOKEN, never argv, so it does not show up in `ps`.
#
# Usage: mcp-gateway-run.sh [--print] <profile> <port>
#   --print   show the command (no token) and exit; used by tests
#
set -euo pipefail

PRINT=0
if [[ "${1:-}" == "--print" ]]; then PRINT=1; shift; fi
PROFILE="${1:?profile required}"
PORT="${2:?port required}"
TOKEN_FILE="${MCP_GATEWAY_TOKEN_FILE:-$HOME/.config/pi-mcp-gateway/token}"

[[ -s "$TOKEN_FILE" ]] || { echo "mcp-gateway-run: token file $TOKEN_FILE missing or empty (run mcp-gateways-install.sh)" >&2; exit 1; }

CMD=(docker mcp gateway run --profile "$PROFILE" --transport streaming --host 127.0.0.1 --port "$PORT")

if [[ "$PRINT" -eq 1 ]]; then echo "${CMD[*]}"; exit 0; fi

MCP_GATEWAY_AUTH_TOKEN="$(tr -d '\n' < "$TOKEN_FILE")"
export MCP_GATEWAY_AUTH_TOKEN
exec "${CMD[@]}"
