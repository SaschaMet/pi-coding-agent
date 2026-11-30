#!/usr/bin/env bash
#
# wt-deps-install.sh — install the machine-wide `wt-deps` tool and its agent hooks.
#
#   scripts/wt-deps-install.sh               install the tool and the Pi extension
#   scripts/wt-deps-install.sh --claude-hook also add a Claude Code SessionStart hook
#   scripts/wt-deps-install.sh --dry-run     print what would happen, change nothing
#   scripts/wt-deps-install.sh --uninstall   remove all of it (backups stay in $TMPDIR)
#
# Touches only: ~/.local/bin/wt-deps, ~/.pi/agent/extensions/wt-deps.ts and, with
# --claude-hook, one SessionStart entry in ~/.claude/settings.json. Every file it
# overwrites or edits is copied to $TMPDIR/wt-deps-backup/ first. It never runs
# sync-pi-config, so it deletes nothing else under ~/.pi/agent.
#
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${WT_DEPS_BIN_DIR:-$HOME/.local/bin}"
EXT_DIR="${WT_DEPS_PI_EXT_DIR:-$HOME/.pi/agent/extensions}"
CLAUDE_SETTINGS="${WT_DEPS_CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
BACKUP_DIR="${TMPDIR:-/tmp}/wt-deps-backup"
HOOK_MARK='wt-deps" --hook'

DRY=0 CLAUDE=0 UNINSTALL=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --claude-hook) CLAUDE=1 ;;
    --uninstall) UNINSTALL=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

do_() { if [[ "$DRY" -eq 1 ]]; then echo "would: $*"; else "$@"; fi; }
backup() {
  [[ -e "$1" ]] || return 0
  do_ mkdir -p "$BACKUP_DIR"
  do_ cp -p "$1" "$BACKUP_DIR/$(basename "$1").$(date +%Y%m%d-%H%M%S)"
}

# Edit settings.json with node so unrelated keys and formatting survive.
edit_claude() { # $1 = add | remove
  [[ -f "$CLAUDE_SETTINGS" ]] || { [[ "$1" = add ]] && echo "no $CLAUDE_SETTINGS" >&2; return 0; }
  backup "$CLAUDE_SETTINGS"
  [[ "$DRY" -eq 1 ]] && { echo "would: $1 SessionStart hook in $CLAUDE_SETTINGS"; return 0; }
  node -e '
    const fs = require("fs");
    const [file, action, mark, bin] = process.argv.slice(1);
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    s.hooks ??= {};
    const list = (s.hooks.SessionStart ??= []);
    const has = (g) => (g.hooks ?? []).some((h) => String(h.command ?? "").includes(mark));
    const kept = list.filter((g) => !has(g));
    if (action === "add") {
      kept.push({ matcher: "startup|resume", hooks: [{ type: "command", timeout: 30,
        command: `[ -x "${bin}" ] && "${bin}" --hook || true` }] });
    }
    if (kept.length) s.hooks.SessionStart = kept; else delete s.hooks.SessionStart;
    fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
  ' "$CLAUDE_SETTINGS" "$1" "$HOOK_MARK" "$BIN_DIR/wt-deps"
}

if [[ "$UNINSTALL" -eq 1 ]]; then
  do_ rm -f "$BIN_DIR/wt-deps" "$EXT_DIR/wt-deps.ts"
  edit_claude remove
  exit 0
fi

do_ mkdir -p "$BIN_DIR" "$EXT_DIR"
backup "$BIN_DIR/wt-deps"
do_ install -m 755 "$REPO_DIR/scripts/wt-deps.sh" "$BIN_DIR/wt-deps"
backup "$EXT_DIR/wt-deps.ts"
do_ install -m 644 "$REPO_DIR/.pi/extensions/wt-deps.ts" "$EXT_DIR/wt-deps.ts"
[[ "$CLAUDE" -eq 1 ]] && edit_claude add
echo "wt-deps installed: $BIN_DIR/wt-deps, $EXT_DIR/wt-deps.ts$([[ "$CLAUDE" -eq 1 ]] && echo ", Claude SessionStart hook")" >&2
