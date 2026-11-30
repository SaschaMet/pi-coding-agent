#!/usr/bin/env bash
# Reuse one installed node_modules across git worktrees of the same repo.
#
# Why: every fresh `npm ci` writes tens of thousands of files, and endpoint
# antivirus scans each one. A symlink creates one file. The first worktree for
# a given lockfile pays the install; its node_modules is then moved (a rename,
# no new files) into a shared cache and linked back. Later worktrees only link.
#
# Safe for single-package repos only. In a workspace monorepo the per-workspace
# node_modules hold relative links into the checkout, so sharing them would
# resolve workspace imports to another checkout's source.
#
# Env:
#   WT_DEPS_CACHE    cache root (default ~/.cache/wt-deps)
#   WT_DEPS_REPO     cache subfolder (default: basename of the main checkout)
#   WT_DEPS_INSTALL  install command (default: npm ci)
set -euo pipefail

lock="package-lock.json"
install_cmd="${WT_DEPS_INSTALL:-npm ci}"
cache_root="${WT_DEPS_CACHE:-$HOME/.cache/wt-deps}"

if [ ! -f "$lock" ]; then
  echo "link-node-modules: no $lock, running: $install_cmd" >&2
  sh -c "$install_cmd"
  exit 0
fi

repo="${WT_DEPS_REPO:-}"
if [ -z "$repo" ]; then
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [ -n "$common" ]; then repo="$(basename "$(dirname "$common")")"; else repo="$(basename "$PWD")"; fi
fi

# Native addons and engines differ by node major and platform, so both are part of the key.
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none)"
key="$( { cat "$lock"; printf '\n%s %s' "$node_major" "$(uname -sm)"; } | shasum -a 256 | cut -c1-16)"
keydir="$cache_root/$repo/$key"

if [ -L node_modules ]; then
  current="$(readlink node_modules)"
  if [ "$current" = "$keydir/node_modules" ]; then
    echo "link-node-modules: already linked ($key)" >&2
    exit 0
  fi
  # Lockfile changed: remove the link itself, never what it points to.
  rm node_modules
elif [ -e node_modules ]; then
  echo "link-node-modules: node_modules is a real directory, leaving it alone" >&2
  exit 0
fi

if [ -d "$keydir/node_modules" ]; then
  ln -s "$keydir/node_modules" node_modules
  echo "link-node-modules: linked to cache ($key), no install" >&2
  exit 0
fi

sh -c "$install_cmd"

mkdir -p "$cache_root/$repo"
# mkdir is the atomic claim: if another worktree won the race, keep our own install.
if ! mkdir "$keydir" 2>/dev/null; then
  echo "link-node-modules: cache entry taken by another install, keeping local node_modules" >&2
  exit 0
fi
if ! mv node_modules "$keydir/node_modules"; then
  rmdir "$keydir"
  echo "link-node-modules: could not move node_modules into the cache, keeping local copy" >&2
  exit 0
fi

# Block accidental `npm install` from changing the shared tree. Top-level dot
# entries (.bin, .cache, .vite, .package-lock.json) stay writable for tools.
find "$keydir/node_modules" -mindepth 1 -maxdepth 1 ! -name '.*' -exec chmod -R a-w {} +
ln -s "$keydir/node_modules" node_modules
echo "link-node-modules: installed and cached ($key)" >&2
