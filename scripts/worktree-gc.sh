#!/usr/bin/env bash
#
# worktree-gc.sh — remove stale linked git worktrees, conservatively.
#
#   worktree-gc.sh                     dry run: print what would happen
#   worktree-gc.sh --apply             act
#   worktree-gc.sh --days <n>          idle threshold in days (default 14, env WORKTREE_GC_DAYS)
#   worktree-gc.sh --root <dir>        folder to scan for repos (repeatable;
#                                      env WORKTREE_GC_ROOTS, colon-separated; default $HOME/Projects)
#   worktree-gc.sh --help
#
# A worktree is removed only when it is unlocked, clean (untracked files count),
# has no operation in progress, its commits are merged into the default branch or
# contained in a remote-tracking branch, and it has been idle for N days. Anything
# else is kept with the first failing reason. A worktree holding another worktree or
# a nested repo is kept too: removal would delete those (git ignores them in status). Removal is `git worktree remove`
# without --force; branches are never deleted and nothing is rm -rf'ed. The job
# never touches the network (no fetch), so a stale remote view only keeps more.
#
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: worktree-gc.sh [--apply] [--days <n>] [--root <dir>]... [--help]

Dry run by default. Removes linked git worktrees that are clean, merged or pushed,
unlocked, and idle for at least <n> days (default 14, env WORKTREE_GC_DAYS).
Roots: --root (repeatable) or WORKTREE_GC_ROOTS (colon-separated); default $HOME/Projects.
Protect a worktree with: git worktree lock <path>
EOF
}

APPLY=0
DAYS="${WORKTREE_GC_DAYS:-14}"
ROOTS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --days)
      [[ $# -ge 2 ]] || { echo "worktree-gc: --days needs a value" >&2; exit 2; }
      DAYS="$2"; shift 2 ;;
    --root)
      [[ $# -ge 2 ]] || { echo "worktree-gc: --root needs a value" >&2; exit 2; }
      ROOTS+=("$2"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "worktree-gc: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$DAYS" in
  ''|*[!0-9]*) echo "worktree-gc: --days must be a non-negative integer, got '$DAYS'" >&2; exit 2 ;;
esac

if [[ ${#ROOTS[@]} -eq 0 ]]; then
  if [[ -n "${WORKTREE_GC_ROOTS:-}" ]]; then
    old_ifs="$IFS"; IFS=':'
    # shellcheck disable=SC2206
    env_roots=($WORKTREE_GC_ROOTS)
    IFS="$old_ifs"
    for r in "${env_roots[@]}"; do [[ -n "$r" ]] && ROOTS+=("$r"); done
  else
    ROOTS=("$HOME/Projects")
  fi
fi
if [[ ${#ROOTS[@]} -eq 0 ]]; then
  echo "worktree-gc: no roots given" >&2
  exit 2
fi

RESOLVED_ROOTS=()
for r in "${ROOTS[@]}"; do
  if [[ ! -d "$r" ]]; then
    echo "worktree-gc: root is not a folder: $r" >&2
    exit 2
  fi
  RESOLVED_ROOTS+=("$(cd "$r" && pwd -P)")
done

# Never let ambient git variables point git at another repo or prompt for input.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0

HOME_REAL="$(cd "$HOME" 2>/dev/null && pwd -P || echo "$HOME")"
if stat -c %Y / >/dev/null 2>&1; then
  mtime() { stat -c %Y "$1" 2>/dev/null; }
else
  mtime() { stat -f %m "$1" 2>/dev/null; }
fi

# Every git call goes through here: repo config must not be able to run a program
# (fsmonitor, hooks) from an unattended job that runs outside every sandbox.
g() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }

TMP_LIST="$(mktemp "${TMPDIR:-/tmp}/worktree-gc.XXXXXX")"
trap 'rm -f "$TMP_LIST" "$TMP_LIST.err"' EXIT

WT_PATHS=() WT_LOCKED=()
EXPIRE="${DAYS}.days.ago"

REMOVED=0 KEPT=0 PRUNED=0 ERRORS=0
SEEN=$'\n'
if [[ "$APPLY" -eq 1 ]]; then MODE="applied"; else MODE="dry run"; fi

oneline() { printf '%s' "$1" | tr '\n' ' ' | sed 's/  */ /g; s/ $//'; }

keep() { # $1 path, $2 reason
  echo "keep $1: $2"
  KEPT=$((KEPT + 1))
}

# Emit repos: folders holding a .git DIRECTORY. A .git file means linked worktree
# or submodule. Never descend into a found repo or node_modules.
find_repos() { # $1 dir, $2 depth
  local dir="$1" depth="$2" sub
  if [[ -d "$dir/.git" && ! -L "$dir/.git" ]]; then
    printf '%s\n' "$dir"
    return 0
  fi
  [[ "$depth" -lt 4 ]] || return 0
  for sub in "$dir"/*/; do
    [[ -d "$sub" ]] || continue
    sub="${sub%/}"
    [[ -L "$sub" ]] && continue
    [[ "$(basename "$sub")" == "node_modules" ]] && continue
    find_repos "$sub" $((depth + 1))
  done
}

default_ref() { # $1 repo; prints a ref or nothing
  local repo="$1" ref
  if ref="$(g -C "$repo" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null)" && [[ -n "$ref" ]] \
    && g -C "$repo" rev-parse -q --verify "$ref^{commit}" >/dev/null 2>&1; then
    printf '%s' "$ref"; return 0
  fi
  for ref in refs/heads/main refs/heads/master; do
    if g -C "$repo" rev-parse -q --verify "$ref^{commit}" >/dev/null 2>&1; then
      printf '%s' "$ref"; return 0
    fi
  done
  return 0
}

# Prints exactly "ok" when the worktree may go, else the first failing reason.
judge() { # $1 repo (resolved), $2 main git common dir (resolved), $3 wt path, $4 locked(0/1), $5 default ref
  local repo="$1" common="$2" wt="$3" locked="$4" dref="$5"
  local real wt_common gitdir status f newest t age now top p nested revs unreach

  [[ "$locked" -eq 0 ]] || { echo "locked"; return 0; }
  [[ -d "$wt" ]] || { echo "folder is missing"; return 0; }
  real="$(cd "$wt" 2>/dev/null && pwd -P)" || { echo "folder is not readable"; return 0; }
  if [[ "$real" == "$repo" || "$real" == "/" || "$real" == "$HOME_REAL" ]]; then
    echo "protected path"; return 0
  fi
  wt_common="$(cd "$wt" && cd "$(g rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P)" || wt_common=""
  # -ef compares device and inode: macOS can spell the same folder in two Unicode forms (NFC/NFD).
  [[ -n "$wt_common" && "$wt_common" -ef "$common" ]] || { echo "not a worktree of this repo"; return 0; }
  # Without its own .git file git walks up to a parent repo and the test above passes.
  top="$(cd "$wt" && cd "$(g rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null && pwd -P)" || top=""
  [[ -n "$top" && "$top" -ef "$real" ]] || { echo "not a worktree of this repo (top level differs)"; return 0; }

  # git status hides ignored paths, and `git worktree remove` deletes them: another
  # worktree or a repo living in an ignored folder would be destroyed with this one.
  for p in "${WT_PATHS[@]}"; do
    [[ "$p" == "$wt" ]] && continue
    case "$p" in "$real"/*|"$wt"/*) echo "contains another worktree"; return 0 ;; esac
  done
  nested="$(find "$wt" -mindepth 2 -name .git -print -quit 2>/dev/null)" || { echo "contains a nested repo (search failed)"; return 0; }
  [[ -z "$nested" ]] || { echo "contains a nested repo"; return 0; }

  status="$(g -C "$wt" status --porcelain 2>&1)" || { echo "dirty: git status failed"; return 0; }
  [[ -z "$status" ]] || { echo "dirty (uncommitted or untracked files)"; return 0; }

  gitdir="$(g -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)" || { echo "git dir unreadable"; return 0; }
  for f in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG sequencer; do
    if [[ -e "$gitdir/$f" ]]; then echo "operation in progress ($f)"; return 0; fi
  done

  if [[ -n "$dref" ]] && g -C "$wt" merge-base --is-ancestor HEAD "$dref" 2>/dev/null; then
    :
  elif [[ -n "$(g -C "$wt" branch -r --contains HEAD 2>/dev/null)" ]]; then
    :
  else
    echo "unmerged and not on any remote branch"; return 0
  fi

  # The worktree's own HEAD reflog is deleted with it, and it is the only record of commits made
  # on a detached HEAD and left behind, also when a branch is checked out now.
  revs="$(g -C "$wt" log -g --format=%H HEAD 2>/dev/null)" || { echo "HEAD reflog unreadable"; return 0; }
  if [[ -n "$revs" ]]; then
    unreach="$(printf '%s\n' "$revs" | g -C "$wt" rev-list --max-count=1 --stdin --not --branches --remotes --tags 2>/dev/null)" \
      || { echo "HEAD reflog check failed"; return 0; }
    [[ -z "$unreach" ]] || { echo "HEAD reflog reaches a commit no branch or tag contains"; return 0; }
  fi

  newest="$(g -C "$wt" log -1 --format=%ct HEAD 2>/dev/null)" || newest=""
  [[ -n "$newest" ]] || { echo "idle time unknown"; return 0; }
  for f in HEAD index logs/HEAD; do
    t="$(mtime "$gitdir/$f")" || t=""
    [[ -n "$t" && "$t" -gt "$newest" ]] && newest="$t"
  done
  now="$(date +%s)"
  age=$((now - newest))
  if [[ "$age" -lt $((DAYS * 86400)) ]]; then
    echo "idle for $((age / 86400)) days, less than $DAYS"; return 0
  fi
  echo "ok"
}

process_repo() { # $1 repo dir
  local repo main common out line dref n
  repo="$1"
  main="$(cd "$repo" && pwd -P)" || { echo "error $repo: unreadable"; ERRORS=$((ERRORS + 1)); return 0; }
  case "$SEEN" in *$'\n'"$main"$'\n'*) return 0 ;; esac
  SEEN="$SEEN$main"$'\n'

  common="$(g -C "$main" rev-parse --git-common-dir 2>&1)" || {
    echo "error $main: $(oneline "$common")"; ERRORS=$((ERRORS + 1)); return 0; }
  common="$(cd "$main" && cd "$common" && pwd -P)" || {
    echo "error $main: cannot resolve git dir"; ERRORS=$((ERRORS + 1)); return 0; }

  # Step A: records whose folder is gone.
  if [[ "$APPLY" -eq 1 ]]; then
    out="$(g -C "$main" worktree prune --expire "$EXPIRE" -v 2>&1)" || {
      echo "error $main: prune failed: $(oneline "$out")"; ERRORS=$((ERRORS + 1)); return 0; }
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      echo "prune $main: $line"; PRUNED=$((PRUNED + 1))
    done <<EOF
$out
EOF
  else
    out="$(g -C "$main" worktree prune --dry-run --expire "$EXPIRE" -v 2>&1)" || {
      echo "error $main: prune preview failed: $(oneline "$out")"; ERRORS=$((ERRORS + 1)); return 0; }
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      echo "would prune $main: $line"; PRUNED=$((PRUNED + 1))
    done <<EOF
$out
EOF
  fi

  # Step B: linked worktrees (the first record is the main checkout). -z keeps a path
  # with a newline in one piece; a git too old for it skips the repo (keeps everything).
  g -C "$main" worktree list --porcelain -z >"$TMP_LIST" 2>"$TMP_LIST.err" || {
    echo "error $main: worktree list failed: $(oneline "$(cat "$TMP_LIST.err")")"; ERRORS=$((ERRORS + 1)); return 0; }
  dref="$(default_ref "$main")"
  WT_PATHS=() WT_LOCKED=()
  while IFS= read -r -d '' line; do
    case "$line" in
      "worktree "*) WT_PATHS+=("${line#worktree }"); WT_LOCKED+=(0) ;;
      locked*) [[ ${#WT_LOCKED[@]} -gt 0 ]] && WT_LOCKED[$((${#WT_LOCKED[@]} - 1))]=1 ;;
    esac
  done <"$TMP_LIST"
  n=1
  while [[ "$n" -lt "${#WT_PATHS[@]}" ]]; do
    decide "$main" "$common" "${WT_PATHS[$n]}" "${WT_LOCKED[$n]}" "$dref"
    n=$((n + 1))
  done
}

decide() { # $1 repo, $2 common, $3 wt, $4 locked, $5 default ref
  local repo="$1" wt="$3" locked="$4" reason msg
  # A missing, unlocked folder is a stale record: step A owns it (a dry run listed it already).
  if [[ "$locked" -eq 0 && ! -d "$wt" ]]; then return 0; fi
  # Only an exact "ok" approves; empty output or a crashed check keeps the worktree.
  reason="$(judge "$@")" || reason="check failed"
  if [[ "$reason" != "ok" ]]; then keep "$wt" "${reason:-check failed}"; return 0; fi
  if [[ "$APPLY" -eq 0 ]]; then
    echo "would remove $wt [repo $repo]"
    REMOVED=$((REMOVED + 1))
    return 0
  fi
  if msg="$(g -C "$repo" worktree remove "$wt" 2>&1)"; then
    echo "remove $wt [repo $repo]"
    REMOVED=$((REMOVED + 1))
  else
    keep "$wt" "git refused ($(oneline "$msg"))"
  fi
}

for root in "${RESOLVED_ROOTS[@]}"; do
  repos="$(find_repos "$root" 0)"
  while IFS= read -r repo; do
    [[ -n "$repo" ]] || continue
    process_repo "$repo"
  done <<EOF
$repos
EOF
done

echo "worktree-gc: $REMOVED removed, $KEPT kept, $PRUNED records pruned ($MODE)"
exit 0
