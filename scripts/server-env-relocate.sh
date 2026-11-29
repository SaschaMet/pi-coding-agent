#!/usr/bin/env bash
# Moves each server project's real .env files out of the project into ~/.secrets/env/<project>/ and
# leaves a symlink behind. On Linux, nono (Landlock) cannot hide one file inside a folder it allows, so
# the secret must live outside every project; Docker follows the link, the agent's bash cannot.
#
#   bash scripts/server-env-relocate.sh [--root <dir>]            dry run: list what would move
#   bash scripts/server-env-relocate.sh [--root <dir>] --apply    move files, leave symlinks
#   bash scripts/server-env-relocate.sh [--root <dir>] --undo     move files back, remove symlinks
#
# Human-run only (production host). Prints paths only, never file contents. Exit 0 = no error,
# 1 = at least one error, 64 = usage error. Template files (.env.example and the other suffixes in
# TEMPLATE_SUFFIXES of scripts/nono-probe.sh) stay in place; the list is read from there so the
# relocation and `nono-probe.sh --audit-env` agree.
#
# Test plan (human, on the server, before the real run). HOME points at the fixture, so the real
# ~/.secrets is untouched:
#   F=$(mktemp -d /tmp/relocate-test-XXXXXX)
#   mkdir -p "$F/home" "$F/root/app/api/deep/er/est" "$F/root/app/.git" "$F/root/app/node_modules/x"
#   for p in app/.env app/.env.local app/.env.example app/api/.env app/.git/.env \
#            app/node_modules/x/.env app/api/deep/er/est/.env; do echo DUMMY=1 > "$F/root/$p"; done
#   HOME=$F/home bash scripts/server-env-relocate.sh --root "$F/root"
#     expect 3 "would move" lines: app/.env, app/.env.local, app/api/.env (target app/api__.env);
#     .env.example, .git, node_modules and the 4-level-deep file are not listed.
#   HOME=$F/home bash scripts/server-env-relocate.sh --root "$F/root" --apply; echo "exit $?"
#     expect 3 "moved" lines, exit 0; `ls -la "$F/root/app"` shows links into $F/home/.secrets/env/app/;
#     `stat -c '%a %n' "$F/home/.secrets" "$F/home/.secrets/env/app" "$F/home/.secrets/env/app/"*` shows
#     700, 700 and 600; `cat "$F/root/app/.env"` still prints DUMMY=1 through the link.
#   HOME=$F/home bash scripts/server-env-relocate.sh --root "$F/root" --apply; echo "exit $?"
#     expect no "moved" line (links are not regular files), exit 0.
#   echo DUMMY=2 > "$F/home/.secrets/env/app/.env.prod"; echo DUMMY=1 > "$F/root/app/.env.prod"
#   HOME=$F/home bash scripts/server-env-relocate.sh --root "$F/root" --apply; echo "exit $?"
#     expect "skip target exists: ..." for .env.prod and exit 1; both files unchanged.
#   rm "$F/home/.secrets/env/app/.env.prod" "$F/root/app/.env.prod"
#   HOME=$F/home bash scripts/server-env-relocate.sh --root "$F/root" --undo; echo "exit $?"
#     expect 3 "restored" lines, exit 0; the files are regular files again with their content.
#   bash scripts/nono-probe.sh --audit-env "$F/root"   lists the restored files (exit 1), as expected.
#   rm -rf "$F"
set -euo pipefail

usage() {
	cat >&2 <<'EOF'
usage: server-env-relocate.sh [--root <dir>] [--apply | --undo]
  (default)     dry run: print "would move" lines, change nothing
  --apply       move each regular .env/.env.* (templates excluded) found in <project> and up to
                3 subfolder levels (skipping .git, node_modules) to ~/.secrets/env/<project>/<rel path
                with / as __>, mode 0600 in 0700 folders, and leave a symlink at the old path
  --undo        (acts at once) move every file a symlink under <root> points to in ~/.secrets/env/ back, remove the link
  --root <dir>  folder whose subfolders are the projects (default: $HOME/server)
EOF
	exit "${1:-64}"
}

ROOT="$HOME/server"
MODE=dry
while [ $# -gt 0 ]; do
	case "$1" in
	--root) [ $# -ge 2 ] || usage; ROOT=$2; shift 2 ;;
	--apply) [ "$MODE" = dry ] || usage; MODE=apply; shift ;;
	--undo) [ "$MODE" = dry ] || usage; MODE=undo; shift ;;
	-h | --help) usage 0 ;;
	*) usage ;;
	esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE_SUFFIXES=$(sed -n 's/^TEMPLATE_SUFFIXES="\(.*\)"$/\1/p' "$SCRIPT_DIR/nono-probe.sh")
[ -n "$TEMPLATE_SUFFIXES" ] || { echo "error: cannot read TEMPLATE_SUFFIXES from $SCRIPT_DIR/nono-probe.sh" >&2; exit 1; }

[ -d "$ROOT" ] || { echo "error: root not found: $ROOT" >&2; exit 64; }
ROOT="$(cd "$ROOT" && pwd -P)"
SECRETS_TOP="$HOME/.secrets"
SECRETS_DIR="$SECRETS_TOP/env"
ERRORS=0

err() { echo "error: $*" >&2; ERRORS=$((ERRORS + 1)); }

is_template() {
	local s
	for s in $TEMPLATE_SUFFIXES; do [ "$1" = ".env.$s" ] && return 0; done
	return 1
}

# make_private_dir <dir>: create if missing and force mode 0700.
make_private_dir() { mkdir -p "$1" && chmod 700 "$1"; }

# Depth 1 = the project folder itself, depth 4 = a file three subfolder levels down.
find_in_project() {
	find "$1" -mindepth 1 -maxdepth 4 \( -name .git -o -name node_modules \) -prune -o "${@:2}" -print0
}

CLAIMED=$'\n'
relocate_project() {
	local project_dir=$1 project src rel name target
	project=$(basename "$project_dir")
	while IFS= read -r -d '' src; do
		name=$(basename "$src")
		is_template "$name" && continue
		rel=${src#"$project_dir"/}
		target="$SECRETS_DIR/$project/${rel//\//__}"
		if [ -e "$target" ] || [ -L "$target" ]; then
			echo "skip target exists: $src -> $target"; err "target exists: $target"; continue
		fi
		case "$CLAIMED" in *$'\n'"$target"$'\n'*)
			echo "skip target claimed twice: $src -> $target"; err "two files map to $target"; continue ;;
		esac
		CLAIMED="$CLAIMED$target"$'\n'
		if [ "$MODE" = dry ]; then echo "would move: $src -> $target"; continue; fi

		if ! { make_private_dir "$SECRETS_TOP" && make_private_dir "$SECRETS_DIR" &&
			make_private_dir "$SECRETS_DIR/$project"; }; then
			echo "skip cannot create folder: $src -> $target"; err "cannot create $SECRETS_DIR/$project"; continue
		fi
		if ! mv -n "$src" "$target" || [ -e "$src" ] || [ ! -f "$target" ]; then
			echo "skip move failed: $src -> $target"; err "move failed: $src"; continue
		fi
		if ! chmod 600 "$target"; then err "chmod 600 failed: $target"; fi
		if ln -s "$target" "$src"; then
			echo "moved: $src -> $target"
		else
			err "symlink failed, moving back: $src"
			mv -n "$target" "$src" || err "move back failed, file is at $target"
		fi
	done < <(find_in_project "$project_dir" -type f \( -name .env -o -name '.env.*' \))
}

restore_project() {
	local project_dir=$1 link target
	while IFS= read -r -d '' link; do
		target=$(readlink "$link") || { err "readlink failed: $link"; continue; }
		case "$target" in "$SECRETS_DIR"/*) ;; *) continue ;; esac
		if [ ! -f "$target" ] || [ -L "$target" ]; then
			echo "skip target missing or not a regular file: $link -> $target"; err "bad target: $target"; continue
		fi
		if ! rm "$link"; then echo "skip cannot remove link: $link -> $target"; err "rm failed: $link"; continue; fi
		if [ -e "$link" ] || [ -L "$link" ]; then
			echo "skip original path is not a link: $link -> $target"; err "non-link at $link"; continue
		fi
		if mv -n "$target" "$link" && [ -f "$link" ] && [ ! -e "$target" ]; then
			echo "restored: $link -> $target"
		else
			err "move back failed: $target"
			[ -e "$link" ] || ln -s "$target" "$link" || err "could not recreate link: $link"
		fi
	done < <(find_in_project "$project_dir" -type l)
}

while IFS= read -r -d '' project_dir; do
	if [ "$MODE" = undo ]; then restore_project "$project_dir"; else relocate_project "$project_dir"; fi
done < <(find "$ROOT" -mindepth 1 -maxdepth 1 -type d ! -name .git -print0 | sort -z)

# Files directly in the root belong to no project; list them so the audit result is not a surprise.
while IFS= read -r -d '' src; do
	is_template "$(basename "$src")" && continue
	echo "skip not in a project folder: $src -> -"
done < <(find "$ROOT" -mindepth 1 -maxdepth 1 -type f \( -name .env -o -name '.env.*' \) -print0)

[ "$ERRORS" -eq 0 ] || { echo "$ERRORS error(s)" >&2; exit 1; }
