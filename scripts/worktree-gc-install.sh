#!/usr/bin/env bash
#
# worktree-gc-install.sh — install the daily stale-worktree cleanup as a launchd user agent.
#
# Usage:
#   scripts/worktree-gc-install.sh              # copy the tool, write the plist, (re)load it
#   scripts/worktree-gc-install.sh --dry-run    # print what would happen, change nothing
#   scripts/worktree-gc-install.sh --no-load    # write files, skip launchctl (tests)
#   scripts/worktree-gc-install.sh --uninstall  # unload, remove plist and installed copy (logs stay)
#
# The job runs the installed copy in ~/.local/bin, never the file in this repo: the
# job runs outside every sandbox and a repo file can be edited by an agent.
# WORKTREE_GC_ROOTS and WORKTREE_GC_DAYS, when set now, are baked into the plist.
#
set -euo pipefail

LABEL="com.pi.worktree-gc"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO_DIR/scripts/worktree-gc.sh"
AGENTS_DIR="${WORKTREE_GC_LAUNCHAGENTS_DIR:-$HOME/Library/LaunchAgents}"
BIN_DIR="${WORKTREE_GC_BIN_DIR:-$HOME/.local/bin}"
LOG_DIR="${WORKTREE_GC_LOG_DIR:-$HOME/Library/Logs/pi-worktree-gc}"
BIN="$BIN_DIR/worktree-gc"
PLIST="$AGENTS_DIR/$LABEL.plist"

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
is_macos() { [[ "$(uname -s)" == "Darwin" ]]; }

xml_escape() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ "$LOAD" -eq 1 ]] && is_macos; then
    do_ launchctl bootout "$uid_domain/$LABEL" 2>/dev/null || true
  fi
  do_ rm -f "$PLIST" "$BIN"
  exit 0
fi

do_ mkdir -p "$BIN_DIR"
do_ install -m 755 "$SRC" "$BIN"

if ! is_macos; then
  echo "launchd is macOS only; add a cron line:"
  echo "30 9 * * * '$BIN' --apply >> \"\$HOME/worktree-gc.log\" 2>&1"
  exit 0
fi

extra_env=""
if [[ -n "${WORKTREE_GC_ROOTS:-}" ]]; then
  extra_env="$extra_env
    <key>WORKTREE_GC_ROOTS</key><string>$(xml_escape "$WORKTREE_GC_ROOTS")</string>"
fi
if [[ -n "${WORKTREE_GC_DAYS:-}" ]]; then
  extra_env="$extra_env
    <key>WORKTREE_GC_DAYS</key><string>$(xml_escape "$WORKTREE_GC_DAYS")</string>"
fi

content="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$BIN")</string>
    <string>--apply</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>$extra_env
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>9</integer>
    <key>Minute</key><integer>30</integer>
  </dict>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG_DIR")/worktree-gc.log</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG_DIR")/worktree-gc.log</string>
</dict>
</plist>
"

do_ mkdir -p "$AGENTS_DIR" "$LOG_DIR"
if [[ "$DRY" -eq 1 ]]; then
  echo "would: write $PLIST (runs $BIN --apply daily at 09:30)"
else
  printf '%s' "$content" > "$PLIST"
fi

if [[ "$LOAD" -eq 1 ]]; then
  do_ launchctl bootout "$uid_domain/$LABEL" 2>/dev/null || true
  # bootstrap right after bootout can fail on a launchd race; one retry fixes it.
  do_ launchctl bootstrap "$uid_domain" "$PLIST" || { sleep 2; do_ launchctl bootstrap "$uid_domain" "$PLIST"; }
fi
exit 0
