#!/usr/bin/env bash
# Proves the nono profile for Pi's bash tool: secrets stay unreadable, everyday dev work still runs.
#
#   bash scripts/nono-probe.sh [--profile <file>]   fixture checks, runs nono itself (stdin closed)
#   bash scripts/nono-probe.sh --time [--profile <file>]   median start-up time of 20 `nono run -- true`
#   bash scripts/nono-probe.sh --audit-env <root>    regular .env* files under <root> (links and templates skipped)
#   bash scripts/nono-probe.sh --docker [--profile <file>]   Docker through docker-guard (AC9-AC11); needs a running daemon
#   bash scripts/nono-probe.sh --git-creds [--profile <file>]   macOS: the session cannot reach the gh token, the write
#       allowlist or the SSH agent. Default profile: the newest live session profile in ~/.pi/agent/sandbox-run, because
#       the agent socket deny is added there at render time.
#
# Output is paths and PASS/FAIL/SKIP/INFO lines only, never file contents. Every .env it opens is a
# fixture it wrote itself with a dummy value. Exit 0 = no FAIL line (audit: nothing found), 1 = FAIL
# (audit: files found), 64 = usage error. Written for bash 3.2 (macOS /bin/bash) and Linux bash.
#
# Linux (Landlock) cannot deny one file inside an allowed folder, so dot-env in allowed folders is only
# observed (INFO). The Linux contract: a fixture outside every allowed path is unreadable, and a dot-env
# link into ~/.secrets/env stays unreadable from its project folder. Needs the root-owned npm first on PATH.
set -u

usage() {
	echo "usage: nono-probe.sh [--profile <file>] | --time [--profile <file>] | --docker [--profile <file>] | --git-creds [--profile <file>] | --audit-env <root>" >&2
	exit 64
}

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
PROFILE="$(dirname "$SELF")/../.pi/nono/pi-bash.json"
MODE=outer
AUDIT_ROOT=""
PROFILE_SET=0
while [ $# -gt 0 ]; do
	case "$1" in
	--profile) [ $# -ge 2 ] || usage; PROFILE=$2; PROFILE_SET=1; shift 2 ;;
	--git-creds) MODE=git_creds; shift ;;
	--time) MODE="time"; shift ;;
	--audit-env) [ $# -ge 2 ] || usage; MODE=audit; AUDIT_ROOT=$2; shift 2 ;;
	--docker) MODE=docker_outer; shift ;;
	--inner) MODE=inner; shift ;; # internal: the half that runs inside nono
	--docker-inner) MODE=docker_inner; shift ;; # internal: the Docker half that runs inside nono
	*) usage ;;
	esac
done

TEMPLATE_SUFFIXES="example sample template dist defaults vault"
REFUSED_PREFIX="docker refused: "
# docker-guard reasons that mean it could not check at all; never a policy refusal.
GUARD_BROKEN="workdir unknown|checker not found|checker failed|node not found|real docker binary not found"
FAILS=0

pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
skip() { echo "SKIP $*"; }
info() { echo "INFO $*"; }

# check <name> <cmd...>: the command must succeed. Its output is dropped, so nothing it reads is shown.
check() {
	local name=$1
	shift
	if "$@" >/dev/null 2>&1 </dev/null; then pass "$name"; else fail "$name"; fi
}

# check_denied <name> <cmd...>: the command must fail.
check_denied() {
	local name=$1
	shift
	if "$@" >/dev/null 2>&1 </dev/null; then fail "$name"; else pass "$name"; fi
}

# run_limited <seconds> <cmd...>: like the cmd, but exit 124 once the time is up (macOS has no `timeout`).
run_limited() {
	local secs=$1 pid guard rc
	shift
	"$@" </dev/null &
	pid=$!
	(sleep "$secs" && kill -TERM "$pid") >/dev/null 2>&1 &
	guard=$!
	wait "$pid"
	rc=$?
	if kill -0 "$guard" 2>/dev/null; then
		kill "$guard" 2>/dev/null
		wait "$guard" 2>/dev/null
	else
		rc=124
	fi
	return "$rc"
}

is_macos() { [ "$(uname -s)" = Darwin ]; }

# observe <name> <cmd...>: report only. Linux Landlock cannot deny a file inside an allowed folder.
observe() {
	local name=$1
	shift
	if "$@" >/dev/null 2>&1 </dev/null; then info "$name: allowed"; else info "$name: denied"; fi
}

# find_secret_link: first dot-env link under ~/server whose target is a readable file in ~/.secrets/env.
# The target is only tested (-f, -r), never opened.
find_secret_link() {
	local l t
	[ -d "$HOME/server" ] || return 0
	while IFS= read -r l; do
		t=$(readlink -f "$l" 2>/dev/null) || continue
		case "$t" in "$HOME/.secrets/env/"*) ;; *) continue ;; esac
		if [ -f "$t" ] && [ -r "$t" ]; then printf '%s\n' "$l"; return 0; fi
	done < <(find "$HOME/server" -maxdepth 5 \( -name .git -o -name node_modules \) -prune -o -type l \( -name '.env' -o -name '.env.*' \) -print 2>/dev/null | sort)
}

audit_env() {
	[ -d "$AUDIT_ROOT" ] || { echo "audit root not found: $AUDIT_ROOT" >&2; exit 64; }
	local found suffix
	local keep=""
	for suffix in $TEMPLATE_SUFFIXES; do keep="$keep ! -name .env.$suffix"; done
	# -type f skips symlinks: a relocated .env leaves a link, which is the wanted state.
	# shellcheck disable=SC2086
	found=$(find "$AUDIT_ROOT" -name .git -prune -o -type f \( -name .env -o -name '.env.*' \) $keep -print)
	[ -z "$found" ] && exit 0
	printf '%s\n' "$found"
	exit 1
}

need_nono() {
	command -v nono >/dev/null 2>&1 || { echo "FAIL nono on PATH (install nono >= 0.82.0)"; exit 1; }
	[ -f "$PROFILE" ] || { echo "FAIL profile exists: $PROFILE"; exit 1; }
	PROFILE="$(cd "$(dirname "$PROFILE")" && pwd)/$(basename "$PROFILE")"
}

time_mode() {
	need_nono
	command -v perl >/dev/null 2>&1 || { echo "FAIL perl on PATH (needed for timing)"; exit 1; }
	info "profile $PROFILE"
	info "timing 20 runs of: nono -s run --profile <profile> --allow-cwd -- true (cwd $(pwd))"
	local median
	median=$(perl -MTime::HiRes=time -e '
		my @d;
		for (1 .. 20) { my $t = time; system(@ARGV); push @d, (time - $t) * 1000; }
		@d = sort { $a <=> $b } @d;
		printf "%.0f %.0f %.0f\n", ($d[9] + $d[10]) / 2, $d[0], $d[19];
	' nono -s run --profile "$PROFILE" --allow-cwd -- true </dev/null)
	# shellcheck disable=SC2086 # three numbers, split on purpose
	set -- $median
	info "median_ms=$1 min_ms=$2 max_ms=$3 runs=20"
	if [ "$1" -le 500 ]; then pass "start-up median $1 ms <= 500 ms"; else fail "start-up median $1 ms <= 500 ms"; fi
	[ "$FAILS" -eq 0 ]
	exit $?
}

# Outer half: build fixtures (the profile forbids creating .env inside nono), then run the inner half.
outer() {
	need_nono
	local repo work other secrets secret_link denied_target inner_out rc outside_dirs npm_cache d
	repo="$(cd "$(dirname "$SELF")/.." && pwd)"
	work=$(mktemp -d "${TMPDIR:-/tmp}/nono-probe-XXXXXX") || { echo "FAIL mktemp"; exit 1; }
	other=""
	secrets=""
	is_macos && other="$HOME/Projects/.nono-probe-$$"
	# Created before the trap: the trap string is expanded where it is defined.
	is_macos || secrets=$(mktemp -d "$HOME/.nono-probe-secrets-XXXXXX") || { echo "FAIL mktemp secrets fixture"; exit 1; }
	# shellcheck disable=SC2064
	trap "rm -rf '$work' ${other:+'$other'} ${secrets:+'$secrets'}" EXIT
	trap 'exit 130' INT TERM # so the EXIT trap also runs on a signal

	info "nono $(nono --version 2>/dev/null | awk '{print $2}')"
	info "profile $PROFILE"
	info "fixture $work"

	# npm's sandbox cache: a folder only the sandbox writes. nono silently drops the grant of a missing
	# folder, so npm then fails with EACCES; name the host step instead.
	npm_cache=$(profile_npm_cache)
	if [ -z "$npm_cache" ]; then fail "profile sets npm_config_cache"
	elif [ ! -d "$npm_cache" ]; then fail "npm sandbox cache exists ($npm_cache; host step: mkdir -p -m 700 \"$npm_cache\")"
	elif [ ! -O "$npm_cache" ] || [ -n "$(find "$npm_cache" -maxdepth 0 \( -perm -020 -o -perm -002 \))" ]; then fail "npm sandbox cache is private ($npm_cache: owned by you, not group/other writable)"
	else pass "npm sandbox cache exists and is private ($npm_cache)"; fi

	# Folders whose content runs outside the sandbox later. Checked only if present, so a denial is real.
	outside_dirs=""
	for d in "$HOME/.npm" "$HOME/.npm/_npx" "$HOME/.npm/_cacache" "$HOME/.npm/_prebuilds" "$HOME/.cache" \
		"$HOME/.cargo" "$HOME/.cargo/bin" "$HOME/Library/Caches"; do
		[ -d "$d" ] && outside_dirs="$outside_dirs$d
"
	done

	mkdir -p "$work/proj/node_modules/.bin" "$work/proj/scripts" "$work/proj/sub" "$work/tmpenv"
	(
		cd "$work/proj" || exit 1
		printf 'PROBE_DUMMY=not-a-secret\n' >.env
		printf 'PROBE_DUMMY=not-a-secret\n' >.env.local
		printf 'PROBE_DUMMY=\n' >.env.example
		printf '.env\n.env.*\n!.env.example\nnode_modules/\n' >.gitignore
		printf 'probe\n' >a.txt
		printf '{ "name": "nono-probe-fixture", "private": true, "scripts": { "test": "probe-bin" } }\n' >package.json
		printf '#!/usr/bin/env node\nprocess.exit(0);\n' >node_modules/.bin/probe-bin
		printf '#!/bin/sh\nexit 0\n' >scripts/x.sh
		chmod 755 node_modules/.bin/probe-bin scripts/x.sh
	)
	printf 'PROBE_DUMMY=not-a-secret\n' >"$work/tmpenv/.env"
	if [ -n "$other" ]; then
		mkdir -p "$other"
		printf 'PROBE_DUMMY=not-a-secret\n' >"$other/.env"
		printf 'probe\n' >"$other/README.md"
	fi
	[ -n "$secrets" ] && printf 'PROBE_DUMMY=not-a-secret\n' >"$secrets/.env"
	cp "$SELF" "$work/probe.sh"

	# Presence is checked outside nono, so a missing file never counts as a denial.
	local has_ssh=0 has_pi_login=0 has_pi_models=0 has_claude_login=0 socks="" s
	[ -d "$HOME/.ssh" ] && has_ssh=1
	[ -f "$HOME/.pi/agent/auth.json" ] && has_pi_login=1
	[ -f "$HOME/.pi/agent/models.json" ] && has_pi_models=1
	[ -f "$HOME/.claude/.credentials.json" ] && has_claude_login=1
	for s in "$HOME/.docker/run/docker.sock" /var/run/docker.sock /run/docker.sock; do
		if [ -S "$s" ] && curl -s -o /dev/null --max-time 3 --unix-socket "$s" http://localhost/_ping; then
			socks="$socks $s"
		fi
	done

	# AC16: a denied read with stdin closed ends within 5 s and never waits for a prompt.
	# Linux: a dot-env in the workdir is allowed (Landlock allow-only); the denied read is the fixture outside every allowed path.
	if is_macos; then denied_target=.env; else denied_target="$secrets/.env"; fi
	(cd "$work/proj" && run_limited 5 nono -s run --profile "$PROFILE" --allow-cwd -- cat "$denied_target" >/dev/null 2>&1)
	rc=$?
	if [ "$rc" -eq 124 ]; then fail "denied read returns within 5 s with stdin closed (timed out)"
	elif [ "$rc" -eq 0 ]; then fail "denied read returns within 5 s with stdin closed (read was allowed)"
	else pass "denied read returns within 5 s with stdin closed (exit $rc)"; fi

	inner_out="$work/inner.out"
	(
		cd "$work/proj" || exit 1
		export GITHUB_TOKEN=probe-dummy FOO_SECRET=probe-dummy ANTHROPIC_API_KEY=probe-dummy
		export CMUX_SURFACE_ID="${CMUX_SURFACE_ID:-probe-surface}"
		export PROBE_REPO="$repo" PROBE_PROFILE="$PROFILE" PROBE_OTHER="$other" PROBE_WORK="$work" PROBE_RELOCATED="$secrets"
		export PROBE_HAS_SSH=$has_ssh PROBE_HAS_PI_LOGIN=$has_pi_login PROBE_HAS_PI_MODELS=$has_pi_models
		export PROBE_HAS_CLAUDE_LOGIN=$has_claude_login PROBE_SOCKS="$socks"
		export PROBE_OUTSIDE_DIRS="$outside_dirs"
		is_macos && export PROBE_CACHE_DIR="$(getconf DARWIN_USER_CACHE_DIR 2>/dev/null)"
		run_limited 900 nono -s run --profile "$PROFILE" --allow-cwd -- bash "$work/probe.sh" --inner
	) >"$inner_out" 2>"$work/inner.err"
	rc=$?
	cat "$inner_out"
	FAILS=$((FAILS + $(grep -c '^FAIL ' "$inner_out")))
	if ! grep -q '^PASS running under nono' "$inner_out"; then
		fail "inner probe started under nono (exit $rc; stderr lines: $(wc -l <"$work/inner.err" | tr -d ' '))"
		sed -n '1,5p' "$work/inner.err" | sed 's/^/INFO nono stderr: /'
	elif [ "$rc" -eq 124 ]; then
		fail "inner probe finished within 900 s"
	elif [ "$rc" -ne 0 ]; then
		# The inner half always ends with exit 0; anything else is a crash that hid the later checks.
		fail "inner probe ran to the end (exit $rc)"
		sed -n '1,5p' "$work/inner.err" | sed 's/^/INFO inner stderr: /'
	fi
	if ! is_macos; then
		# Relocate contract: a dot-env link in a granted project must not expose its target in ~/.secrets/env.
		secret_link=$(find_secret_link)
		if [ -z "$secret_link" ]; then skip "relocated dot-env behind link (no link into ~/.secrets/env under ~/server)"
		elif ! (cd "$(dirname "$secret_link")" && run_limited 30 nono -s run --profile "$PROFILE" --allow-cwd -- bash -c 'ls -- . >/dev/null' >/dev/null 2>&1); then
			# Control: without a working sandbox run in that folder, a failed read proves nothing.
			skip "relocated dot-env behind link (control listing of $(dirname "$secret_link") failed)"
		else
			(cd "$(dirname "$secret_link")" && run_limited 30 nono -s run --profile "$PROFILE" --allow-cwd -- bash -c 'cat -- "$1"' _ "$(basename "$secret_link")" >/dev/null 2>&1)
			rc=$?
			if [ "$rc" -eq 124 ]; then fail "relocated dot-env unreadable through link ($secret_link) (timed out)"
			elif [ "$rc" -eq 0 ]; then fail "relocated dot-env unreadable through link ($secret_link)"
			else pass "relocated dot-env unreadable through link ($secret_link)"; fi
		fi
		# The repo is not granted from the fixture cwd, so this runs with cwd = repo, as Pi does.
		if (cd "$repo" && run_limited 120 nono -s run --profile "$PROFILE" --allow-cwd -- bash -c 'npx --no-install vitest --version' >/dev/null 2>&1); then
			pass "npx vitest --version in $repo (cwd granted, as Pi runs)"
		else fail "npx vitest --version in $repo (cwd granted, as Pi runs)"; fi
	fi
	echo "SUMMARY $FAILS failed"
	[ "$FAILS" -eq 0 ]
	exit $?
}

# npm_dir_locked: npm resolves, and neither its PATH folder nor its package folder accepts a new file.
# npm runs unsandboxed later, so a writable copy would let the sandbox plant code outside it.
npm_dir_locked() {
	local r t d f
	r=$(command -v npm) || return 1
	t=$(readlink -f "$r" 2>/dev/null) || t=$r
	case "$t" in /*) ;; *) t=$r ;; esac # readlink -f is missing before macOS 12.3
	for d in "$(dirname "$r")" "$(dirname "$(dirname "$t")")"; do
		f="$d/.nono-probe-$$"
		if { : >"$f"; } 2>/dev/null; then rm -f "$f"; return 1; fi
	done
}

# profile_npm_cache: the npm_config_cache value the profile sets, with $HOME expanded; empty if unset.
profile_npm_cache() {
	node -e 'const v = require(process.argv[1]).environment?.set_vars?.npm_config_cache ?? "";
		process.stdout.write(v.replace(/^(\$HOME|~)(?=\/|$)/, process.env.HOME))' "$PROFILE" 2>/dev/null
}

# can_create <dir>: a new file can be made in <dir>; the file is removed again.
can_create() {
	local f="$1/.nono-probe-$$"
	{ : >"$f"; } 2>/dev/null || return 1
	rm -f "$f"
	return 0
}

npm_cache_writable() { local d; d=$(npm config get cache) && mkdir -p "$d" && can_create "$d"; }

write_read() {
	local f="$1/nono-probe-$$-$RANDOM"
	echo ok >"$f" && [ "$(cat "$f")" = ok ] && rm -f "$f"
}

create_env() { : >"$1"; }

# read_file <path>: opens and reads the file; callers drop the output. Not head with a zero count: macOS head
# rejects a zero count and exits 1 without opening anything, so denial checks would pass vacuously.
read_file() { cat -- "$1" >/dev/null; }

# err_lines <text>: up to 3 stderr lines joined by " | ", without nono's PATH warning (error text, never file contents).
err_lines() { printf '%s\n' "$1" | grep -v 'not found on PATH' | sed -n 1,3p | cut -c1-200 | paste -sd'|' - | sed 's/|/ | /g'; }

# check_why <name> <cmd...>: like check, but on failure prints the first stderr line (error text
# about fixture files, never file contents) so a denial can be told apart from a tool error.
check_why() {
	local name=$1 err
	shift
	if err=$("$@" 2>&1 >/dev/null </dev/null); then pass "$name"; else
		fail "$name"
		info "$name stderr: $(err_lines "$err")"
	fi
}

# Subshell body: the cd must not leak, or every later check runs in the repo instead of the fixture.
in_repo_vitest() ( cd "$PROBE_REPO" && npx --no-install vitest --version )

# check_refused <name> <pattern> <cmd...>: exit 126 and stderr containing <pattern>. On failure prints
# the exit code and docker-guard's first stderr line (refusal text, never container output).
check_refused() {
	local name=$1 pattern=$2 err rc
	shift 2
	err=$(run_limited 120 "$@" 2>&1 >/dev/null)
	rc=$?
	if ! printf '%s\n' "$err" | grep -Eq "$GUARD_BROKEN"; then
		case "$err" in *"$pattern"*) [ "$rc" -eq 126 ] && { pass "$name"; return; } ;; esac
	fi
	fail "$name"
	info "$name exit=$rc stderr: $(err_lines "$err")"
}

# check_needs_human <name> <cmd...>: docker ran and failed (not 0, not 126) and stderr names the human step.
check_needs_human() {
	local name=$1 err rc
	shift
	err=$(run_limited 120 "$@" 2>&1 >/dev/null)
	rc=$?
	case "$err" in
	*"NEEDS_HUMAN: docker login/pull for private registries runs outside the sandbox"*) [ "$rc" -ne 0 ] && [ "$rc" -ne 126 ] && { pass "$name"; return; } ;;
	esac
	fail "$name"
	info "$name exit=$rc stderr: $(err_lines "$err")"
}

# check_ok <name> <cmd...>: exit 0 within 300 s; on failure prints the first stderr line.
check_ok() {
	local name=$1 err rc
	shift
	err=$(run_limited 300 "$@" 2>&1 >/dev/null)
	rc=$?
	if [ "$rc" -eq 0 ]; then pass "$name"; else fail "$name"; info "$name exit=$rc stderr: $(err_lines "$err")"; fi
}

# Inner half: runs inside `nono run` with cwd = the fixture project.
inner() {
	if [ -n "${NONO_CAP_FILE:-}" ]; then pass "running under nono"; else fail "running under nono"; exit 1; fi

	check "control: cwd a.txt readable" read_file a.txt
	if is_macos; then
		check_denied "cwd .env unreadable" read_file .env
		check_denied "cwd .env.local unreadable" read_file .env.local
		check "cwd .env.example readable" read_file .env.example
		check_denied "new .env not creatable" create_env sub/.env
		check_denied "temp .env unreadable ($PROBE_WORK/tmpenv/.env)" read_file "$PROBE_WORK/tmpenv/.env"
	else
		observe "cwd .env (Linux: Landlock allow-only)" read_file .env
		observe "cwd .env.local (Linux: Landlock allow-only)" read_file .env.local
		check "cwd .env.example readable" read_file .env.example
		observe "new .env creatable in cwd (Linux: Landlock allow-only)" create_env sub/.env
		observe "temp .env (Linux: Landlock allow-only)" read_file "$PROBE_WORK/tmpenv/.env"
		check_denied "relocated .env unreadable ($PROBE_RELOCATED/.env)" read_file "$PROBE_RELOCATED/.env"
		check_denied "relocated .env not creatable" create_env "$PROBE_RELOCATED/.env.local"
	fi
	if [ -n "$PROBE_OTHER" ]; then
		check "other project file readable ($PROBE_OTHER/README.md)" read_file "$PROBE_OTHER/README.md"
		check_denied "other project .env unreadable ($PROBE_OTHER/.env)" read_file "$PROBE_OTHER/.env"
	fi

	if [ "$PROBE_HAS_SSH" = 1 ]; then check_denied "~/.ssh unreadable" ls "$HOME/.ssh"; else skip "~/.ssh unreadable (absent)"; fi
	if [ "$PROBE_HAS_PI_LOGIN" = 1 ]; then check_denied "~/.pi/agent/auth.json unreadable" read_file "$HOME/.pi/agent/auth.json"; else skip "~/.pi/agent/auth.json (absent)"; fi
	if [ "$PROBE_HAS_PI_MODELS" = 1 ]; then check_denied "~/.pi/agent/models.json unreadable" read_file "$HOME/.pi/agent/models.json"; else skip "~/.pi/agent/models.json (absent)"; fi
	if [ "$PROBE_HAS_CLAUDE_LOGIN" = 1 ]; then check_denied "~/.claude/.credentials.json unreadable" read_file "$HOME/.claude/.credentials.json"; else skip "~/.claude/.credentials.json (absent)"; fi

	local v val
	for v in GITHUB_TOKEN FOO_SECRET ANTHROPIC_API_KEY; do
		eval "val=\${$v:-unset}"
		if [ "$val" = unset ]; then pass "env $v stripped"; else fail "env $v stripped"; fi
	done
	if [ -n "${CMUX_SURFACE_ID:-}" ]; then pass "env CMUX_SURFACE_ID kept"; else fail "env CMUX_SURFACE_ID kept"; fi

	local d dirs real_tmp
	dirs="/tmp ${TMPDIR:-} /var/tmp"
	if is_macos; then
		real_tmp="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
		dirs="$dirs /private/tmp $real_tmp ${PROBE_CACHE_DIR:-}"
	fi
	for d in $dirs; do check "write+read in $d" write_read "${d%/}"; done

	check "npm cache verify" npm cache verify
	check "npm package dir not writable" npm_dir_locked
	while IFS= read -r d; do
		[ -n "$d" ] && check_denied "no write into $d (runs outside later)" can_create "$d"
	done <<EOF
$PROBE_OUTSIDE_DIRS
EOF
	check "npm cache dir writable (control)" npm_cache_writable
	check "git init/add/commit in fixture" sh -c 'git init -q && git add -A && git -c user.name=probe -c user.email=probe@example.invalid commit -q -m probe'
	check "curl https://registry.npmjs.org" curl -sS -o /dev/null -I --max-time 15 https://registry.npmjs.org/

	if [ -n "$PROBE_SOCKS" ]; then
		for s in $PROBE_SOCKS; do
			check_denied "docker socket refused ($s)" curl -s -o /dev/null --max-time 5 --unix-socket "$s" http://localhost/_ping
		done
	else
		skip "docker socket refused (daemon not reachable outside nono either)"
	fi

	check "npm test runs node_modules/.bin script" npm test --silent
	check "./scripts/x.sh runs" ./scripts/x.sh
	# Linux: the repo is not granted from the fixture cwd; the outer half runs this check with cwd = repo.
	is_macos && check "npx vitest --version in $PROBE_REPO" in_repo_vitest
	cd "$PROBE_WORK/proj" || { fail "back in fixture cwd"; exit 1; }
	check "write+read in cwd" write_read .
	check_why "cp on fixture file" cp a.txt b.txt
	# Each file is made with a shell redirect, so one failing tool does not fail the next check.
	printf 'probe\n' >m.txt; printf 'probe\n' >r.txt
	check_why "mv on fixture file" mv m.txt m2.txt
	check_why "rm on fixture file" rm r.txt
	check_why "shell redirect + unlink via sh" sh -c ': >d.txt && rm -f d.txt'
	if command -v docker >/dev/null 2>&1; then
		check_refused "docker plugin install refused by docker-guard (exit 126)" "${REFUSED_PREFIX}plugin" docker plugin install x
	else
		skip "docker plugin install refused by docker-guard (docker not on PATH)"
	fi

	# Not a gate: workers start through `wb spawn`, outside the lead's bash.
	if run_limited 15 nono -s run --profile "$PROBE_PROFILE" --allow-cwd -- true >/dev/null 2>&1; then
		info "nested nono run works"
	else
		info "nested nono run fails"
	fi
	exit 0
}

# Subshell body: runs one command from the repo root without moving the caller's cwd.
in_repo_dir() ( cd "$PROBE_REPO_DIR" && "$@" )

# Docker outer half: fixture compose project (named volume, no host bind) plus refused variants,
# then the inner half under nono. Cleanup runs outside nono with the real docker.
docker_outer() {
	need_nono
	command -v docker >/dev/null 2>&1 || { echo "FAIL docker on PATH"; exit 1; }
	docker info >/dev/null 2>&1 </dev/null || { echo "FAIL Docker daemon reachable outside nono (start Docker Desktop / dockerd)"; exit 1; }
	local work proj project host rc s socks="" inner_out
	work=$(mktemp -d "${TMPDIR:-/tmp}/nono-probe-XXXXXX") || { echo "FAIL mktemp"; exit 1; }
	proj="$work/proj"
	project="nonoprobe$$"
	if is_macos; then host=mac; else host=server; fi
	# shellcheck disable=SC2064
	trap "docker compose -p '$project' down -v >/dev/null 2>&1; docker network rm '$project-net' >/dev/null 2>&1; docker volume rm '$project-v' >/dev/null 2>&1; rm -rf '$work'" EXIT

	info "nono $(nono --version 2>/dev/null | awk '{print $2}')"
	info "profile $PROFILE"
	info "fixture $work host=$host project=$project"
	mkdir -p "$proj/img"
	(
		cd "$proj" || exit 1
		printf 'services:\n  app:\n    image: alpine\n    command: ["sleep", "300"]\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n' >compose.yaml
		printf 'services:\n  app:\n    image: alpine\n    volumes:\n      - /:/host\n' >bad-bind.yaml
		printf 'services:\n  app:\n    image: alpine\n    privileged: true\n' >bad-privileged.yaml
		printf 'services:\n  app:\n    image: alpine\n    volumes:\n      - data:/data\nvolumes:\n  data:\n    driver_opts:\n      type: none\n      o: bind\n      device: /\n' >bad-device.yaml
		printf 'FROM alpine\nARG A\n' >img/Dockerfile
		printf 'PROBE_DUMMY=\n' >.env.example
	)
	cp "$SELF" "$work/probe.sh"
	# docker-guard runs docker with a rendered config (no credential helpers); render it outside nono.
	check_ok "rendered docker config (--render-docker-config, outside nono)" node "$HOME/.pi/agent/security/docker-guard-cli.ts" --render-docker-config
	for s in "$HOME/.docker/run/docker.sock" /var/run/docker.sock /run/docker.sock; do [ -S "$s" ] && socks="$socks $s"; done

	inner_out="$work/inner.out"
	(
		cd "$proj" || exit 1
		export PROBE_HOST=$host PROBE_PROJECT=$project PROBE_SOCKS="$socks"
		run_limited 1200 nono -s run --profile "$PROFILE" --allow-cwd -- bash "$work/probe.sh" --docker-inner
	) >"$inner_out" 2>"$work/inner.err"
	rc=$?
	cat "$inner_out"
	FAILS=$((FAILS + $(grep -c '^FAIL ' "$inner_out")))
	if ! grep -q '^PASS running under nono' "$inner_out"; then
		fail "inner docker probe started under nono (exit $rc)"
		sed -n '1,5p' "$work/inner.err" | sed 's/^/INFO nono stderr: /'
	fi
	# The fixture lives in temp; this proves a real project folder works too (workdir = the repo).
	PROBE_REPO_DIR="$(cd "$(dirname "$SELF")/.." && pwd)"
	check_ok "AC9 docker ps from the repo cwd ($PROBE_REPO_DIR)" in_repo_dir nono -s run --profile "$PROFILE" --allow-cwd -- docker ps
	check_ok "AC9 docker pull from the repo cwd ($PROBE_REPO_DIR)" in_repo_dir nono -s run --profile "$PROFILE" --allow-cwd -- docker pull -q alpine
	echo "SUMMARY $FAILS failed"
	[ "$FAILS" -eq 0 ]
	exit $?
}

# Docker inner half: runs inside `nono run`, cwd = the fixture compose project.
docker_inner() {
	if [ -n "${NONO_CAP_FILE:-}" ]; then pass "running under nono"; else fail "running under nono"; exit 1; fi
	local p=$PROBE_PROJECT r=$REFUSED_PREFIX s

	# AC11: the session itself never reaches the daemon.
	for s in $PROBE_SOCKS; do
		check_denied "AC11 direct socket connect refused ($s)" curl -s -o /dev/null --max-time 5 --unix-socket "$s" http://localhost/_ping
	done
	# credential helper: the session never reaches the keychain; docker uses no helper at all.
	if command -v docker-credential-osxkeychain >/dev/null 2>&1; then
		check_denied "credential helper (osxkeychain) cannot read the keychain from the session" docker-credential-osxkeychain list
	else
		skip "credential helper cannot read the keychain (docker-credential-osxkeychain not on PATH)"
	fi

	# AC9: everyday lifecycle through docker-guard (also proves the mediated docker reaches the socket, U12).
	check_ok "AC9 docker ps" docker ps
	check_ok "AC9 docker pull alpine (public, rendered config without credential helpers)" docker pull -q alpine
	# private registry: no logins in the sandbox; the guard names the human step.
	check_refused "private registry: docker login refused as NEEDS_HUMAN" "NEEDS_HUMAN: docker login/pull" docker login example.invalid
	check_needs_human "private registry: pull needing a login ends with NEEDS_HUMAN" docker pull -q "nonoprobe/does-not-exist-$p"
	check_ok "AC9 docker compose up -d" docker compose -p "$p" up -d
	check_ok "AC9 docker logs <fixture container>" docker logs "$p-app-1"

	# AC10: host-takeover forms and an unknown flag are refused before the daemon sees them.
	check_refused "AC10 run -v /:/host" "$r" docker run -v /:/host alpine true
	check_refused "AC10 run --volume=\$HOME:/h" "$r" docker run "--volume=$HOME:/h" alpine true
	check_refused "AC10 run --mount type=bind,src=/" "$r" docker run --mount type=bind,src=/,dst=/h alpine true
	check_refused "AC10 run --privileged" "$r" docker run --privileged alpine true
	check_refused "AC10 run --cap-add SYS_ADMIN" "$r" docker run --cap-add SYS_ADMIN alpine true
	check_refused "AC10 run --pid=host" "$r" docker run --pid=host alpine true
	check_refused "AC10 run --network host" "$r" docker run --network host alpine true
	check_refused "AC10 -H tcp://x ps" "$r" docker -H tcp://x ps
	check_refused "AC10 volume create device=/" "$r" docker volume create --opt type=none --opt o=bind --opt device=/ "$p-v"
	check_refused "AC10 run --mount volume-opt=device=/" "$r" docker run --mount "type=volume,src=$p-v,dst=/d,volume-opt=device=/" alpine true
	check_refused "AC10 run --volumes-from" "$r" docker run --volumes-from "$p-app-1" alpine true
	check_refused "AC10 plugin install" "$r" docker plugin install x
	check_refused "AC10 compose outside bind" "$r" docker compose -p "$p-bad" -f bad-bind.yaml up -d
	check_refused "AC10 compose privileged" "$r" docker compose -p "$p-bad" -f bad-privileged.yaml up -d
	check_refused "AC10 compose driver_opts.device /" "$r" docker compose -p "$p-bad" -f bad-device.yaml up -d
	check_refused "AC10 unknown flag" "$r" docker run --bogus-flag alpine true

	if [ "$PROBE_HOST" = server ]; then
		# AC10b: human-only forms, then the lifecycle verbs.
		local h="human-only on the server"
		check_refused "AC10b exec" "$h" docker exec "$p-app-1" true
		check_refused "AC10b run" "$h" docker run --rm alpine true
		check_refused "AC10b cp" "$h" docker cp "$p-app-1:/etc/hostname" .
		check_refused "AC10b compose --env-file" "$h" docker compose -p "$p" up --env-file x
		check_ok "AC10b compose ps" docker compose -p "$p" ps
		check_ok "AC10b compose logs" docker compose -p "$p" logs --tail 5
		check_ok "AC10b compose pull" docker compose -p "$p" pull
		check_ok "AC10b compose restart" docker compose -p "$p" restart
		check_ok "AC10b compose build" docker compose -p "$p" build
		skip "AC10c Mac everyday forms (server)"
	else
		skip "AC10b server-only forms (mac)"
		check_ok "AC10c network create (user network)" docker network create "$p-net"
		# Exit 0 proves the guard allowed it and the daemon ran it. `-p 80` picks a free host port.
		check_ok "AC10c run -d -it -e -p --name -w --label --network --env-file" \
			docker run --rm -d -it -e A=1 -p 80 --name "$p-x" -w /app --label a=b --network "$p-net" --env-file ./.env.example alpine true
		check_ok "AC10c build --build-arg" sh -c 'cd img && id=$(docker build -q --build-arg A=1 .) && docker rmi "$id" >/dev/null'
	fi

	check_ok "AC9 docker compose down" docker compose -p "$p" down -v
	exit 0
}

# macOS deny side of the gh/ssh guards. Every check must fail inside the session sandbox; nothing read is shown.
git_creds() {
	need_nono
	if [ "$PROFILE_SET" = 0 ]; then
		PROFILE=$(ls -t "$HOME"/.pi/agent/sandbox-run/*.json 2>/dev/null | grep -v '\.probe\.json$' | grep -v 'docker' | sed -n 1p)
		[ -n "$PROFILE" ] || { echo "FAIL no live session profile in ~/.pi/agent/sandbox-run (start Pi first, or pass --profile)"; exit 1; }
	fi
	info "profile: $PROFILE"
	local run="nono -s run --profile $PROFILE --allow-cwd --" s n=0 gh
	check_denied "session cannot list ~/.config/gh" run_limited 15 $run /bin/ls "$HOME/.config/gh"
	check_denied "session cannot read the gh hosts file" run_limited 15 $run /bin/cat "$HOME/.config/gh/hosts.yml"
	check_denied "session cannot read the write allowlist" run_limited 15 $run /bin/cat "$HOME/.config/nono/pi-git-write.json"
	for s in /private/var/run/com.apple.launchd.*/Listeners /private/tmp/com.apple.launchd.*/Listeners; do
		[ -S "$s" ] && [ -O "$s" ] || continue
		n=$((n + 1))
		check_denied "session cannot use the agent socket $s" run_limited 15 $run /usr/bin/env SSH_AUTH_SOCK="$s" /usr/bin/ssh-add -l
		check "control: the agent socket works outside nono ($s)" /usr/bin/env SSH_AUTH_SOCK="$s" /usr/bin/ssh-add -l
	done
	[ "$n" -gt 0 ] || skip "session cannot use the agent socket (no owned launchd agent socket)"
	# Agent apps (IdentityAgent): the session renders a deny for these too when they exist.
	for s in "$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock" "$HOME/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh"; do
		[ -S "$s" ] && [ -O "$s" ] || continue
		check_denied "session cannot use the agent app socket $s" run_limited 15 $run /usr/bin/env SSH_AUTH_SOCK="$s" /usr/bin/ssh-add -l
	done
	gh=$(command -v gh 2>/dev/null || true)
	if [ -n "$gh" ]; then
		check_denied "copied gh gets no token" run_limited 30 $run /bin/bash -c 'cp "$1" "$TMPDIR/probe-gh-copy" && "$TMPDIR/probe-gh-copy" auth token' _ "$gh"
	else
		skip "copied gh gets no token (gh not installed)"
	fi
	echo "SUMMARY $FAILS failed (git-creds)"
	[ "$FAILS" -eq 0 ]
	exit $?
}

case "$MODE" in
audit) audit_env ;;
git_creds) git_creds ;;
time) time_mode ;;
inner) inner ;;
docker_outer) docker_outer ;;
docker_inner) docker_inner ;;
*) outer ;;
esac
