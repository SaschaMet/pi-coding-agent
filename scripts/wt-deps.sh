#!/usr/bin/env bash
# wt-deps: share installed dependencies across git worktrees on this machine.
#
# Why: every fresh install writes tens of thousands of files, and endpoint
# antivirus scans each one. A symlink is one file. The first worktree for a
# given lockfile pays the install; its dependency folder is then moved (a
# rename, no new files) into a shared cache and linked back. Later worktrees
# only link.
#
# Usage:
#   wt-deps [dir]          ensure: link from the cache, or install and then cache
#   wt-deps --hook [dir]   agent-start hook: only ever links (never installs),
#                          only in a linked git worktree, always exits 0
#
# Adapters (one per ecosystem, all use the same cache layout):
#   node   package-lock.json | pnpm-lock.yaml | bun.lock(b) | yarn.lock (v1)
#
# Safety: a shared folder is only used if nothing in it points back into the
# checkout. Pre-checks skip workspaces and file:/link: dependencies; post-install
# probes refuse to cache a tree that holds links leaving it or embeds the
# checkout path. Files an install writes outside the folder are reported, not shared.
#
# Env:
#   WT_DEPS_DISABLE=1  do nothing
#   WT_DEPS_CACHE      cache root (default ~/.cache/wt-deps)
#   WT_DEPS_REPO       cache subfolder (default: basename of the main checkout)
#   WT_DEPS_INSTALL    install command, replaces the adapter default
#   WT_DEPS_NODE_DIRS  extra dirs searched for node when it is not on PATH
set -euo pipefail

MODE=ensure
TARGET=.
for a in "$@"; do
  case "$a" in
    --hook) MODE=hook ;;
    -h | --help) sed -n '2,/^set -e/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "wt-deps: unknown option $a" >&2; exit 2 ;;
    *) TARGET="$a" ;;
  esac
done

[ "${WT_DEPS_DISABLE:-}" = 1 ] && exit 0
cd "$TARGET" 2>/dev/null || exit 0

# Agent and Orca setup shells are often non-interactive, so nvm never ran and
# `node` is missing from PATH. Without it the cache key cannot include the node
# major, and one key for every node version would mix native addons. Look in the
# usual install dirs, newest nvm version first; if still absent, do nothing.
if ! command -v node >/dev/null 2>&1; then
  nvm_dirs="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V -r | tr '\n' ':' || true)"
  PATH="$PATH:${WT_DEPS_NODE_DIRS-$nvm_dirs/opt/homebrew/bin:/usr/local/bin}"
  export PATH
fi

# Hook output goes to stdout so an agent harness can show it as context.
say() {
  if [ "$MODE" = hook ]; then echo "wt-deps: $*"; else echo "wt-deps: $*" >&2; fi
}

top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[ -n "$top" ] && cd "$top"
gitdir="$(git rev-parse --path-format=absolute --git-dir 2>/dev/null || true)"
common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"

if [ "$MODE" = hook ]; then
  # Only a linked worktree: a main checkout is the owner's own install to manage.
  [ -n "$gitdir" ] && [ "$gitdir" != "$common" ] || exit 0
fi

cache_root="${WT_DEPS_CACHE:-$HOME/.cache/wt-deps}"
repo="${WT_DEPS_REPO:-}"
if [ -z "$repo" ]; then
  if [ -n "$common" ]; then repo="$(basename "$(dirname "$common")")"; else repo="$(basename "$PWD")"; fi
fi

# Install command output must not reach a hook's stdout; it only ever runs in ensure mode.
run_install() { sh -c "$1"; }

# Files an install created outside the dependency folder, as a sorted list.
outside_state() {
  [ -n "$gitdir" ] || return 0
  git status --porcelain --ignored 2>/dev/null | grep -v -E '(^|/)node_modules/?$' | sort || true
}

# ---------------------------------------------------------------- node adapter
node_unsafe_reason() {
  if grep -q -E '"workspaces"' package.json; then echo "workspaces in package.json"; return; fi
  if [ -f pnpm-workspace.yaml ]; then echo "pnpm-workspace.yaml"; return; fi
  if [ -f lerna.json ]; then echo "lerna.json"; return; fi
  if grep -q -E '"(file|link|portal|workspace):' package.json; then echo "file:/link:/workspace: dependency"; return; fi
}

# Exit 0 if the tree holds no link leaving it and no embedded checkout path.
node_tree_is_portable() {
  local nm="$1" checkout="$2" leaks
  leaks="$(node -e '
    const fs = require("fs"), path = require("path");
    const root = fs.realpathSync(process.argv[1]);
    let bad = [];
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink()) {
          const t = path.resolve(fs.realpathSync(path.dirname(p)), fs.readlinkSync(p));
          if (t !== root && !t.startsWith(root + path.sep)) bad.push(p + " -> " + t);
        } else if (e.isDirectory()) walk(p);
      }
    })(root);
    if (bad.length) { console.log(bad.slice(0, 3).join("; ")); process.exit(1); }
  ' "$nm" 2>&1)" || { echo "link leaves node_modules: $leaks"; return 1; }
  # pnpm and bun write shims that hard-code the absolute install path.
  if [ -d "$nm/.bin" ] && grep -rIl -F -- "$checkout" "$nm/.bin" >/dev/null 2>&1; then
    echo "node_modules/.bin embeds the checkout path"; return 1
  fi
}

node_adapter() {
  [ -f package.json ] || return 0
  if ! command -v node >/dev/null 2>&1; then say "node: node not found on PATH, skipping"; return 0; fi
  # Fast no-op: a real folder is the owner's or a prior install's; never clobber it.
  if [ -e node_modules ] && [ ! -L node_modules ]; then return 0; fi

  local pms="" pm cmd lock f
  for f in package-lock.json pnpm-lock.yaml bun.lock bun.lockb yarn.lock; do
    [ -f "$f" ] || continue
    case "$f" in
      package-lock.json) pm=npm; cmd="npm ci" ;;
      pnpm-lock.yaml) pm=pnpm; cmd="pnpm install --frozen-lockfile" ;;
      bun.lock | bun.lockb) pm=bun; cmd="bun install --frozen-lockfile" ;;
      yarn.lock)
        if ! head -n 3 yarn.lock | grep -q 'yarn lockfile v1'; then say "node: yarn berry lockfile, not supported, skipping"; return 0; fi
        pm=yarn; cmd="yarn install --frozen-lockfile" ;;
    esac
    case " $pms " in *" $pm "*) ;; *) pms="$pms $pm"; lock="$f" ;; esac
  done
  pms="${pms# }"
  if [ -z "$pms" ]; then return 0; fi
  case "$pms" in *" "*) say "node: several lockfiles ($pms), skipping"; return 0 ;; esac
  pm="$pms"
  case "$pm" in
    npm) cmd="npm ci" ;;
    pnpm) cmd="pnpm install --frozen-lockfile" ;;
    bun) cmd="bun install --frozen-lockfile" ;;
    yarn) cmd="yarn install --frozen-lockfile" ;;
  esac
  cmd="${WT_DEPS_INSTALL:-$cmd}"

  # Native addons and engines differ by node major and platform, so both are part of the key.
  local major key keydir
  major="$(node -p 'process.versions.node.split(".")[0]')"
  key="$( { cat "$lock"; printf '\n%s %s' "$major" "$(uname -sm)"; [ "$pm" = npm ] || printf ' %s' "$pm"; } | shasum -a 256 | cut -c1-16)"
  keydir="$cache_root/$repo/$key"

  if [ -L node_modules ]; then
    local current
    current="$(readlink node_modules)"
    if [ "$current" = "$keydir/node_modules" ]; then return 0; fi
    # Only ever drop a link into our own cache; a foreign link is the owner's.
    case "$current" in "$cache_root"/*) rm node_modules ;; *) return 0 ;; esac
  fi

  local reason
  reason="$(node_unsafe_reason)"
  if [ -n "$reason" ]; then
    say "node: $reason, not sharing"
    if [ "$MODE" = ensure ]; then run_install "$cmd"; fi
    return 0
  fi

  if [ -d "$keydir/node_modules" ]; then
    ln -s "$keydir/node_modules" node_modules
    say "node: linked node_modules from cache ($pm, $key), no install"
    return 0
  fi

  if [ "$MODE" = hook ]; then
    # Never install from a hook: it runs outside the agent's sandbox. The agent
    # runs `wt-deps` itself, which installs once and caches for later worktrees.
    say "node: no cached node_modules for this lockfile yet. Run \`wt-deps\` instead of \`$cmd\` so later worktrees share it."
    return 0
  fi

  local before after
  before="$(outside_state)"
  run_install "$cmd"
  after="$(outside_state)"

  if [ ! -d node_modules ]; then return 0; fi
  if [ "$before" != "$after" ]; then
    # Not a reason to skip: generated files outside node_modules are not a
    # correctness trap (they are absent, not wrong), and unrelated tools may
    # write there during a slow install. Tell the agent so it can regenerate.
    say "node: files outside node_modules changed during install ($(diff <(echo "$before") <(echo "$after") | sed -n 's/^> //p' | head -3 | tr '\n' ',')); linked worktrees will not have them"
  fi
  local why
  if ! why="$(node_tree_is_portable "$PWD/node_modules" "$PWD")"; then
    say "node: $why, keeping a local copy"; return 0
  fi

  mkdir -p "$cache_root/$repo"
  # mkdir is the atomic claim: if another worktree won the race, keep our own install.
  if ! mkdir "$keydir" 2>/dev/null; then
    say "node: cache entry taken by another install, keeping local node_modules"; return 0
  fi
  if ! mv node_modules "$keydir/node_modules"; then
    rmdir "$keydir"
    say "node: could not move node_modules into the cache, keeping local copy"; return 0
  fi
  # Block accidental `npm install` from changing the shared tree. Top-level dot
  # entries (.bin, .cache, .vite, .package-lock.json) stay writable for tools.
  find "$keydir/node_modules" -mindepth 1 -maxdepth 1 ! -name '.*' -exec chmod -R a-w {} +
  ln -s "$keydir/node_modules" node_modules
  say "node: installed and cached ($pm, $key)"
}

if [ "$MODE" = hook ]; then
  # A hook must never block or fail an agent session.
  node_adapter || true
  exit 0
fi
node_adapter
