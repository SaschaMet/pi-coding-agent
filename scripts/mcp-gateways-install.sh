#!/usr/bin/env bash
#
# mcp-gateways-install.sh — install one launchd user agent per shared Docker MCP
# gateway profile, so Pi sessions connect to a single gateway each instead of
# every session spawning its own `docker mcp gateway run` stdio set.
#
# Usage:
#   scripts/mcp-gateways-install.sh              # write token + plists, (re)load them
#   scripts/mcp-gateways-install.sh --dry-run    # print what would happen, change nothing
#   scripts/mcp-gateways-install.sh --no-load    # write files, skip launchctl (tests)
#   scripts/mcp-gateways-install.sh --uninstall  # unload and remove the plists (token stays)
#
# Ports must match .pi/mcp.json (test/mcp-gateways.test.ts checks this).
#
set -euo pipefail

# sandbox was removed from .pi/mcp.json on 2026-12-01 (docs/reference/mcp-gateways.md); only shared profiles belong here.
PROFILES=(context7:8812 fetch_web_search:8813)
LABEL_PREFIX="com.pi.mcp-gateway"

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_SCRIPT="$REPO_DIR/scripts/mcp-gateway-run.sh"
AGENTS_DIR="${MCP_GATEWAY_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
TOKEN_FILE="${MCP_GATEWAY_TOKEN_FILE:-$HOME/.config/pi-mcp-gateway/token}"
LOG_DIR="${MCP_GATEWAY_LOG_DIR:-$HOME/Library/Logs/pi-mcp-gateway}"

DRY=0 LOAD=1 UNINSTALL=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --no-load) LOAD=0 ;;
    --uninstall) UNINSTALL=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

do_() { if [[ "$DRY" -eq 1 ]]; then echo "would: $*"; else "$@"; fi; }
uid_domain="gui/$(id -u)"

if [[ "$UNINSTALL" -eq 1 ]]; then
  for p in "${PROFILES[@]}"; do
    label="$LABEL_PREFIX.${p%%:*}"
    [[ "$LOAD" -eq 1 ]] && do_ launchctl bootout "$uid_domain/$label" 2>/dev/null || true
    do_ rm -f "$AGENTS_DIR/$label.plist"
  done
  exit 0
fi

# Token: created once, 0600, reused so Pi's mcp.json header keeps working.
if [[ ! -s "$TOKEN_FILE" ]]; then
  if [[ "$DRY" -eq 1 ]]; then
    echo "would: create token $TOKEN_FILE (0600)"
  else
    mkdir -p "$(dirname "$TOKEN_FILE")"
    (umask 077 && openssl rand -hex 32 > "$TOKEN_FILE")
    chmod 600 "$TOKEN_FILE"
  fi
fi

[[ "$DRY" -eq 1 ]] || mkdir -p "$AGENTS_DIR" "$LOG_DIR"

for p in "${PROFILES[@]}"; do
  profile="${p%%:*}" port="${p##*:}"
  label="$LABEL_PREFIX.$profile"
  plist="$AGENTS_DIR/$label.plist"
  content="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$RUN_SCRIPT</string>
    <string>$profile</string>
    <string>$port</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin</string>
    <key>MCP_GATEWAY_TOKEN_FILE</key><string>$TOKEN_FILE</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/$profile.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/$profile.log</string>
</dict>
</plist>
"
  if [[ "$DRY" -eq 1 ]]; then
    echo "would: write $plist (profile=$profile port=$port)"
  else
    printf '%s' "$content" > "$plist"
  fi
  if [[ "$LOAD" -eq 1 ]]; then
    do_ launchctl bootout "$uid_domain/$label" 2>/dev/null || true
    do_ launchctl bootstrap "$uid_domain" "$plist"
  fi
done
exit 0
