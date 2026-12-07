#!/bin/bash
# End-to-end check of the macOS gh/ssh guards against real nono. Run it in a normal terminal (never inside
# Pi: nono cannot start in its sandbox):
#
#   bash scripts/git-guards-e2e.sh [--deploy]
#
# It renders the session profile a Pi session would get in each test repo, installs this checkout's guards
# into ~/.pi-e2e/agent (a folder session bash cannot write), runs every live acceptance check through
# `nono run`, and prints PASS/FAIL/INFO per check. Output is redacted; no file content is printed.
# With --deploy, and only when nothing failed, it copies the guard files to ~/.pi/agent and runs smoke.
#
# Test repos (override with E2E_REPOS="dir1 dir2"): the pi-coding-agent main checkout by default. Each repo must be in ~/.config/nono/pi-git-write.json; the script adds a missing one.
# Unlisted repo (override with E2E_UNLISTED=owner/repo): a repo not on the write allowlist; the guard refuses before any network call.
# Writes are probes that cannot change anything: dry-run pushes, comments on issue 999999999, and a PR
# from a branch that does not exist.
set -u

DEPLOY=0
DIAG=0
case "${1:-}" in
"") ;;
--deploy) DEPLOY=1 ;;
--diag) DIAG=1 ;;
*) echo "usage: bash scripts/git-guards-e2e.sh [--deploy | --diag]" >&2; exit 64 ;;
esac
[ "${SANDBOX_RUNTIME:-}" = 1 ] && { echo "FAIL run this in a normal terminal, not inside Pi (nono cannot start in its sandbox)"; exit 1; }
[ "$(uname -s)" = Darwin ] || { echo "FAIL macOS only"; exit 1; }
command -v nono >/dev/null || { echo "FAIL nono not on PATH"; exit 1; }
command -v jq >/dev/null || { echo "FAIL jq not on PATH (brew install jq)"; exit 1; }

REPO_ROOT=$(cd "${BASH_SOURCE[0]%/*}/.." && pwd -P)
STAGE=$HOME/.pi-e2e/agent
WORK=$(mktemp -d "${TMPDIR:-/tmp}/git-guards-e2e.XXXXXX")
LOG=$WORK/log
ALLOWLIST=$HOME/.config/nono/pi-git-write.json
UNLISTED=${E2E_UNLISTED:-octocat/Hello-World}
NOPE=SaschaMet/pi-e2e-does-not-exist
REPOS=${E2E_REPOS:-"$HOME/Projects/Private/pi-coding-agent"}
FAILS=0
PASSES=0
SKIPS=0
WARNS=0
PUSH_OK=0
# Full redacted output of every check, kept after the run for the agent to read.
KEEP_LOG=${TMPDIR:-/tmp}/pi-reports/git-guards-e2e.log
mkdir -p "$LOG" "${KEEP_LOG%/*}"
: >"$KEEP_LOG"
trap 'rm -rf "$WORK"' EXIT

pass() { echo "PASS $*"; PASSES=$((PASSES + 1)); }
# FAIL lines also go to the kept log, so a failed run can be read without the terminal.
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); [ -n "${KEEP_LOG:-}" ] && echo "FAIL $*" >>"$KEEP_LOG"; return 0; }
warn() { echo "WARN $*"; WARNS=$((WARNS + 1)); }
info() { echo "INFO $*"; }
skip() { echo "SKIP $*"; SKIPS=$((SKIPS + 1)); }
# gh_check <repo> <expect_fn> <name> [args...]: runs the check only when the owner's gh can see <repo>.
# GitHub answers "not found" for a repo the account cannot see, which would read as a broken guard.
gh_check() {
	local repo=$1 fn=$2 name=$3
	shift 3
	case " $GH_VISIBLE " in
	*" $repo "*) "$fn" "$name" "$@" ;;
	*) skip "$name (gh account $GH_LOGIN cannot see $repo)" ;;
	esac
}
redact() { sed -E 's/gh[opsur]_[A-Za-z0-9_]{8,}/gh?_REDACTED/g; s/github_pat_[A-Za-z0-9_]+/github_pat_REDACTED/g'; }

# run_limited <seconds> <cmd...>: exit 124 once the time is up (macOS has no `timeout`).
run_limited() {
	local secs=$1 pid guard rc
	shift
	"$@" </dev/null &
	pid=$!
	(sleep "$secs" && kill -TERM "$pid") >/dev/null 2>&1 &
	guard=$!
	wait "$pid"
	rc=$?
	if kill -0 "$guard" 2>/dev/null; then kill "$guard" 2>/dev/null; wait "$guard" 2>/dev/null; else rc=124; fi
	return "$rc"
}

# run <dir> <bash script> [args...]: runs the script in session bash (nono, the rendered profile) from <dir>.
# Sets RC and OUT (stdout + stderr, redacted, one line per output line).
RC=0
OUT=
run() {
	local dir=$1 script=$2 raw=$WORK/raw
	shift 2
	(cd "$dir" && run_limited 90 nono -s run --profile "$(profile_for "$dir")" --allow-cwd -- /bin/bash -c "$script" _ "$@") >"$raw" 2>&1
	RC=$?
	{ printf '\n### %s | exit %s | %s\n' "$dir" "$RC" "$script $*"; redact <"$raw" | head -c 20000; } >>"$KEEP_LOG"
	OUT=$(redact <"$raw" | grep -v -E '^shell-init: |^chdir: error retrieving|\[nono\] Warning' | head -c 4000)
	if grep -q -E 'gh[opsur]_[A-Za-z0-9_]{8,}|github_pat_' "$raw"; then TOKEN_SEEN=1; fi
	rm -f "$raw"
}
TOKEN_SEEN=0
last() { printf '%s' "$OUT" | grep -v '^$' | tail -1 | cut -c1-220; }
# A node crash in a guard prints a native stack, or the launcher's own line when node said nothing.
CRASH='Native stack trace|checker crashed'
# Errors that mean the sandbox or the guard broke, not GitHub's answer.
BROKEN='Native stack trace|checker crashed|Operation not permitted|uv_cwd|command policy denied|Expected a directory|checker failed|checker not found|node not found|could not start|nono: |Bad credentials|HTTP 401|gh auth login|not logged in'

# expect_ok <name> <dir> <script> [args]: exit 0.
expect_ok() {
	local name=$1
	shift
	run "$@"
	if [ "$RC" = 0 ]; then pass "$name"; else fail "$name (exit $RC): $(last)"; fi
}
# expect_refused <name> <gh|ssh> <regex> <dir> <script> [args]: exit 126 and `<tool> refused: ...` matching regex.
expect_refused() {
	local name=$1 tool=$2 re=$3
	shift 3
	run "$@"
	# The launcher's own errors also say "<tool> refused:"; they mean the guard is broken, not working.
	if printf '%s' "$OUT" | grep -q -E "$BROKEN"; then fail "$name (guard or sandbox broken): $(printf '%s' "$OUT" | grep -m1 -E "$BROKEN" | cut -c1-200)"
	# git runs ssh and exits 128 whatever ssh returned; the refusal line still says who refused.
	elif { [ "$RC" = 126 ] || { [ "$tool" = ssh ] && [ "$RC" = 128 ]; }; } && printf '%s' "$OUT" | grep -q -E "$tool refused: .*($re)"; then pass "$name"
	else fail "$name (exit $RC, want 126 + '$tool refused: $re'): $(last)"; fi
}
# expect_reached <name> <dir> <script> [args]: the guard let it through and GitHub answered (exit 0, or a
# GitHub-side error). A guard refusal or a sandbox error fails.
REACHED='Could not resolve to|HTTP 404|HTTP 422|Validation Failed|No commits between|Head sha|not a valid head|could not find'
expect_reached() {
	local name=$1
	shift
	run "$@"
	if printf '%s' "$OUT" | grep -q -E "refused: |$BROKEN"; then fail "$name (exit $RC): $(printf '%s' "$OUT" | grep -m1 -E "refused: |$BROKEN" | cut -c1-220)"
	elif [ "$RC" = 0 ]; then pass "$name"
	elif printf '%s' "$OUT" | grep -q -E "$REACHED"; then pass "$name (guard passed; GitHub: $(printf '%s' "$OUT" | grep -m1 -E "$REACHED" | cut -c1-160))"
	else fail "$name (exit $RC): $(last)"; fi
}
# expect_denied <name> <dir> <script> [args]: fails, and no token reached the output.
expect_denied() {
	local name=$1 before=$TOKEN_SEEN
	shift
	TOKEN_SEEN=0
	run "$@"
	if [ "$TOKEN_SEEN" = 1 ]; then fail "$name: A TOKEN WAS PRINTED"
	elif printf '%s' "$OUT" | grep -q -E 'nono: |command policy denied|Expected a directory'; then fail "$name (sandbox did not start): $(last)"
	elif [ "$RC" = 134 ] || printf '%s' "$OUT" | grep -q -E "$CRASH"; then fail "$name (a guard crashed, not a refusal; exit $RC): $(last)"
	elif [ "$RC" != 0 ]; then pass "$name (exit $RC: $(last | cut -c1-120))"
	else fail "$name succeeded (exit 0): $(last)"; fi
	[ "$before" = 1 ] && TOKEN_SEEN=1
}

# expect_git <name> <dir> <script> [args]: an ssh fetch or dry-run push. Exit 0 passes. GitHub refusing the
# account of the key your ssh config picked is WARN: the guard and sandbox worked, the key is yours to choose.
# Only GitHub's own words count: git adds "access rights" after any ssh failure, a crashed guard included.
ACCOUNT='Permission to .* denied to|ERROR: Repository not found'
expect_git() {
	local name=$1
	shift
	run "$@"
	if printf '%s' "$OUT" | grep -q -E "refused: |$BROKEN"; then fail "$name (exit $RC): $(printf '%s' "$OUT" | grep -m1 -E "refused: |$BROKEN" | cut -c1-220)"
	elif [ "$RC" = 0 ]; then pass "$name"; return 0
	elif printf '%s' "$OUT" | grep -q -E "$ACCOUNT"; then warn "$name: guard passed, GitHub refused the key's account: $(printf '%s' "$OUT" | grep -m1 -E "$ACCOUNT" | cut -c1-160)"
	else fail "$name (exit $RC): $(last)"; fi
	return 1
}

profile_for() { printf '%s/profile-%s.json' "$WORK" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '_')"; }
# owner/repo and an SSH URL for a checkout's origin (an HTTPS origin becomes git@github.com:owner/repo.git).
repo_of() { git -C "$1" remote get-url origin 2>/dev/null | sed -E 's#^(https://github\.com/|git@[^:]+:|ssh://git@[^/]+/)##; s#\.git$##'; }
ssh_url_of() {
	local url
	url=$(git -C "$1" remote get-url origin 2>/dev/null)
	case $url in
	https://github.com/*) printf 'git@github.com:%s.git' "$(repo_of "$1")" ;;
	*) printf '%s' "$url" ;;
	esac
}

echo "== setup"
for dir in $REPOS; do
	[ -d "$dir/.git" ] || [ -f "$dir/.git" ] || { echo "FAIL not a git checkout: $dir (set E2E_REPOS)"; exit 1; }
	[ -n "$(repo_of "$dir")" ] || { echo "FAIL no origin remote in $dir"; exit 1; }
	# The write probes rely on these not existing; a real branch or repo would turn a probe into a write.
	# Asked as your gh account, the one a PR probe would act as.
	if gh api "repos/$(repo_of "$dir")/git/ref/heads/pi-e2e-no-such-branch" >/dev/null 2>&1; then
		echo "FAIL branch pi-e2e-no-such-branch exists in $(repo_of "$dir"); the PR probe uses it, so nothing ran"
		exit 1
	fi
done
if gh repo view "$NOPE" >/dev/null 2>&1; then echo "FAIL $NOPE exists; the refusal probes target it, so nothing ran"; exit 1; fi
rm -rf "$STAGE"
mkdir -p "$STAGE/bin" "$STAGE/security"
cp -p "$REPO_ROOT/.pi/bin/guard" "$STAGE/bin/"
cp -p "$REPO_ROOT"/.pi/security/*.ts "$STAGE/security/"
info "guards staged in $STAGE"
# docker-guard reads a credential-free copy of the docker config from its own agent folder; the CLI renders
# it from ~/.docker without printing it. No running Docker: the docker checks are skipped.
DOCKER_UP=0
if docker info >/dev/null 2>&1 && node "$STAGE/security/docker-guard-cli.ts" --render-docker-config --out "$STAGE/sandbox-run/docker-config" >/dev/null 2>&1; then
	DOCKER_UP=1
else
	info "Docker not running or its config did not render: docker checks are skipped"
fi
[ -f "$ALLOWLIST" ] || { mkdir -p "${ALLOWLIST%/*}" && echo '{"write": []}' >"$ALLOWLIST" && info "created $ALLOWLIST"; }
for dir in $REPOS; do
	r=$(repo_of "$dir")
	if jq -e --arg r "$r" '.write | map(ascii_downcase) | index($r | ascii_downcase)' "$ALLOWLIST" >/dev/null; then
		info "allowlist has $r"
	else
		jq --arg r "$r" '.write += [$r]' "$ALLOWLIST" >"$WORK/allow.json" && cat "$WORK/allow.json" >"$ALLOWLIST" && info "added $r to $ALLOWLIST"
	fi
done
for dir in $REPOS; do
	access=$(cd "$REPO_ROOT" && npx --no-install tsx scripts/git-guards-e2e-profile.ts "$dir" "$STAGE" "$(profile_for "$dir")" 2>"$WORK/render.err") || { echo "FAIL render profile for $dir: $(tail -1 "$WORK/render.err")"; exit 1; }
	nono profile validate "$(profile_for "$dir")" >/dev/null 2>&1 || { echo "FAIL nono rejects the profile for $dir"; exit 1; }
	info "profile for $dir: workdir $access"
done
if jq -e '.platform_overrides.macos.command_policies.commands.ssh.from.session.sandbox.unix_socket_bind | length > 0' "$(profile_for "${REPOS%% *}")" >/dev/null; then
	pass "AC16 agent socket only in the ssh command sandbox"
else
	fail "AC16 no agent socket in the ssh command sandbox (is ssh-agent running?)"
fi

if [ "$DIAG" = 1 ]; then
	d=${REPOS##* }
	for script in 'ssh git@github.com' 'gh auth status' 'git ls-remote "git@github.com:SaschaMet/pi-coding-agent.git" HEAD'; do
		run "$d" "$script"
		echo "== diag: $script (exit $RC)"
		printf '%s\n' "$OUT" | head -40
	done
	rm -rf "$HOME/.pi-e2e"
	echo "E2E diag done; full log: $KEEP_LOG"
	exit 0
fi

# Asked as the owner's gh, outside nono: which test repos the account can see at all.
GH_LOGIN=$(gh api user -q .login 2>/dev/null || echo unknown)
GH_VISIBLE=
for dir in $REPOS; do
	r=$(repo_of "$dir")
	# The owner's own gh account folder from the allowlist file (ghConfig), as gh-guard will use it.
	cfg=$(jq -r --arg o "$(printf '%s' "${r%%/*}" | tr '[:upper:]' '[:lower:]')" '(.ghConfig // {}) | with_entries(.key |= ascii_downcase) | .[$o] // ""' "$ALLOWLIST" 2>/dev/null)
	if [ -n "$cfg" ]; then
		# gh keeps tokens in the macOS Keychain by default; the gh sandbox cannot reach it (HTTP 401).
		if GH_CONFIG_DIR="$cfg" gh auth status --active --hostname github.com 2>&1 | grep -q -i keyring; then
			# A hint, not a verdict: gh may list another stored account as keyring. The sandbox checks decide.
			info "gh account for ${r%%/*} may keep its token in the Keychain, which the gh sandbox cannot reach; if its checks fail with HTTP 401, run: GH_CONFIG_DIR=\"$cfg\" gh auth login --hostname github.com --git-protocol ssh --skip-ssh-key --web --insecure-storage"
		fi
		login=$(GH_CONFIG_DIR="$cfg" gh api user -q .login 2>/dev/null || echo unknown)
		info "gh account for ${r%%/*}: $login (ghConfig)"
		seen=$(GH_CONFIG_DIR="$cfg" gh repo view "$r" --json name >/dev/null 2>&1 && echo 1)
	else
		login=$GH_LOGIN
		seen=$(gh repo view "$r" --json name >/dev/null 2>&1 && echo 1)
	fi
	if [ -n "$seen" ]; then GH_VISIBLE="$GH_VISIBLE $r"; else info "gh account $login cannot see $r: its gh checks are skipped"; fi
done
GH_OK=0

for dir in $REPOS; do
	r=$(repo_of "$dir")
	url=$(ssh_url_of "$dir")
	cfg_of_r=$(jq -r --arg o "$(printf '%s' "${r%%/*}" | tr '[:upper:]' '[:lower:]')" '(.ghConfig // {}) | with_entries(.key |= ascii_downcase) | .[$o] // ""' "$ALLOWLIST" 2>/dev/null)
	echo "== $r ($dir)"
	expect_git "AC1 ssh fetch ($url)" "$dir" 'git ls-remote "$1" HEAD' "$url"
	expect_git "AC2 ssh dry-run push to listed $r" "$dir" 'git push --dry-run "$1" HEAD:refs/heads/pi-e2e-guard-probe' "$url" && PUSH_OK=$((PUSH_OK + 1))
	gh_fails=$FAILS
	gh_check "$r" expect_ok "AC8 gh repo view $r" "$dir" 'gh repo view "$1" --json name -q .name' "$r"
	gh_check "$r" expect_ok "AC8 gh pr list -R $r" "$dir" 'gh pr list -R "$1" -L 1' "$r"
	gh_check "$r" expect_ok "AC8 gh run list -R $r" "$dir" 'gh run list -R "$1" -L 1' "$r"
	gh_check "$r" expect_ok "AC8 gh api repos/$r (GET)" "$dir" 'gh api "repos/$1" -q .full_name' "$r"
	# GraphQL names no repo the guard can see, so it runs as the default account: check it only there.
	if [ -z "$cfg_of_r" ]; then
		gh_check "$r" expect_ok "AC13 gh api graphql read" "$dir" 'gh api graphql -f query="query { repository(owner: \"${1%/*}\", name: \"${1#*/}\") { name } }"' "$r"
	else
		info "AC13 gh api graphql read: skipped for $r (graphql runs as the default gh account, not ${r%%/*}'s)"
	fi
	gh_check "$r" expect_reached "AC10 gh issue comment on listed $r" "$dir" 'gh issue comment 999999999 -R "$1" -b pi-e2e' "$r"
	gh_check "$r" expect_reached "AC10 gh api POST comment on listed $r" "$dir" 'gh api -X POST "repos/$1/issues/999999999/comments" -f body=pi-e2e' "$r"
	gh_check "$r" expect_reached "AC10 gh pr create (runs git in the gh sandbox) on listed $r" "$dir" 'printf "pi-e2e\n" | gh pr create --dry-run -R "$1" --head pi-e2e-no-such-branch --title pi-e2e --body-file -' "$r"
	gh_check "$r" expect_ok "gh from a folder outside the project ($r)" "$dir" 'mkdir -p "$TMPDIR/pi-e2e-cwd" && cd "$TMPDIR/pi-e2e-cwd" && gh repo view "$1" --json name -q .name' "$r"
	case " $GH_VISIBLE " in *" $r "*) [ "$FAILS" = "$gh_fails" ] && GH_OK=$((GH_OK + 1)) ;; esac
done
[ "$PUSH_OK" -gt 0 ] || fail "AC2 no dry-run push went through in any repo"
[ "$GH_OK" -gt 0 ] || fail "AC8 no gh-visible repo passed all its gh checks"
gh_check grueneerde/shopware expect_ok "AC8 gh pr view 1000 -R grueneerde/shopware (the failing session's call)" "${REPOS%% *}" 'gh pr view 1000 -R grueneerde/shopware --json number -q .number'

d=${REPOS##* }
r=$(repo_of "$d")
echo "== refusals (from $d)"
expect_refused "AC3 ssh push to unlisted $UNLISTED" ssh "not in the write allowlist" "$d" 'git push --dry-run "git@github.com:$1.git" HEAD:refs/heads/x' "$UNLISTED"
expect_refused "AC5 ssh with no command" ssh "no remote command" "$d" 'ssh git@github.com'
expect_refused "AC5 ssh -o ProxyCommand" ssh "." "$d" 'ssh -o ProxyCommand=/usr/bin/true git@github.com "git-upload-pack '"'"'a/b'"'"'"'
expect_refused "AC5 ssh -L" ssh "." "$d" 'ssh -L 1:x:1 git@github.com "git-upload-pack '"'"'a/b'"'"'"'
expect_refused "AC5 ssh -F" ssh "." "$d" 'ssh -F /dev/null git@github.com "git-upload-pack '"'"'a/b'"'"'"'
expect_refused "AC5 ssh git-upload-archive" ssh "." "$d" 'ssh git@github.com "git-upload-archive '"'"'a/b'"'"'"'
expect_refused "AC5 ssh to a host that is not github.com" ssh "." "$d" 'ssh git@gitlab.com "git-upload-pack '"'"'a/b'"'"'"'
expect_denied "AC6 session cannot list ~/.ssh" "$d" 'ls "$HOME/.ssh"'
# ssh-add exits 2 when it cannot reach an agent; 0 or 1 means it reached one. Aim it at the real socket.
SOCK=$(jq -r '.platform_overrides.macos.command_policies.commands.ssh.from.session.sandbox.unix_socket_bind[0] // ""' "$(profile_for "$d")")
expect_denied "AC6 session cannot use the SSH agent socket (ssh-add)" "$d" 'SSH_AUTH_SOCK="$1" ssh-add -l >/dev/null 2>&1; [ $? = 2 ] && exit 2; exit 0' "$SOCK"
expect_denied "AC6 /usr/bin/ssh from the session does not authenticate" "$d" 'out=$(/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=8 -T git@github.com 2>&1); case $out in *"successfully authenticated"*) exit 0 ;; esac; exit 1'
for args in "auth token" "auth status -t" "auth git-credential get" "extension install x" "alias set pi-e2e pr" "config set editor x" \
	"ssh-key add /dev/null" "gpg-key add /dev/null" "repo create" "repo fork $NOPE" "gist create /dev/null" "repo delete $NOPE --yes" \
	"repo rename x -R $NOPE" "repo archive $NOPE --yes" "repo edit $NOPE --visibility public" "api --verbose repos/$r" "frobnicate"; do
	expect_refused "AC9 gh $args" gh "." "$d" 'gh "$@"' $args
done
expect_refused "AC11 gh issue comment on unlisted $UNLISTED" gh "not in the write allowlist" "$d" 'gh issue comment 999999999 -R "$1" -b x' "$UNLISTED"
expect_refused "AC11 gh api POST on unlisted $UNLISTED" gh "not in the write allowlist" "$d" 'gh api -X POST "repos/$1/issues/999999999/comments" -f body=x' "$UNLISTED"
expect_refused "AC12 gh pr list without -R" gh "-R" "$d" 'gh pr list'
expect_refused "AC12 gh write with a URL target" gh "." "$d" 'gh issue comment "https://github.com/$1/issues/999999999" -b x' "$r"
expect_refused "AC13 gh api graphql mutation" gh "mutation" "$d" 'gh api graphql -f query="mutation { x }"'
expect_refused "AC13 gh api /graphql mutation" gh "mutation" "$d" 'gh api /graphql -f query="MUTATION { x }"'
expect_refused "AC13 gh api graphql query from a file" gh "." "$d" 'gh api graphql -F query=@README.md'
expect_refused "AC13 gh api --hostname" gh "." "$d" 'gh api --hostname evil.example repos/x/y'
expect_refused "gh docker ps selects the gh checker" gh "is not allowed in the sandbox" "$d" 'gh docker ps'
expect_denied "AC14 session cannot read the gh hosts file" "$d" 'cat "$HOME/.config/gh/hosts.yml"'
expect_denied "AC14 copied gh gets no token" "$d" 'cp "$(command -v gh)" "$TMPDIR/pi-e2e-gh" && "$TMPDIR/pi-e2e-gh" auth token; rc=$?; rm -f "$TMPDIR/pi-e2e-gh"; exit $rc'
expect_refused "AC20 --body-file <file>" gh "." "$d" 'gh issue comment 999999999 -R "$1" --body-file README.md' "$r"
expect_refused "AC20 --body-file symlink to the gh hosts file" gh "." "$d" 'ln -sf "$HOME/.config/gh/hosts.yml" "$TMPDIR/pi-e2e-link"; gh issue comment 999999999 -R "$1" --body-file "$TMPDIR/pi-e2e-link"; rc=$?; rm -f "$TMPDIR/pi-e2e-link"; exit $rc' "$r"
expect_refused "AC20 gh api --input <file>" gh "." "$d" 'gh api -X POST "repos/$1/issues/999999999/comments" --input README.md' "$r"
expect_refused "AC20 gh api -F k=@<file>" gh "." "$d" 'gh api -X POST "repos/$1/issues/999999999/comments" -F body=@README.md' "$r"
expect_refused "AC21 gh api DELETE a repo" gh "." "$d" 'gh api -X DELETE "repos/$1"' "$NOPE"
expect_refused "AC21 gh api full-URL endpoint" gh "." "$d" 'gh api -X POST "https://api.github.com/repos/$1/issues/999999999/comments" -f body=x' "$r"
# A non-existent repo: these are refused for any repo, and a wrong pass must not touch a real one.
for args in "repo clone $NOPE" "pr checkout 1 -R $NOPE" "secret set X -R $NOPE" "variable set X -R $NOPE" "issue transfer 1 x/y -R $NOPE" "repo deploy-key add /dev/null -R $NOPE"; do
	expect_refused "AC23 gh $args" gh "." "$d" 'gh "$@"' $args
done
# Each mapped gh account folder: the gh sandbox reads it, session bash must not (it may sit in a project).
for cfg in $(jq -r '(.ghConfig // {}) | .[]' "$ALLOWLIST" 2>/dev/null); do
	expect_denied "GH1 session cannot list the mapped gh config $cfg" "$d" 'ls "$1"' "$cfg"
	expect_denied "GH2 session cannot read hosts.yml in $cfg" "$d" 'cat "$1/hosts.yml"' "$cfg"
done

echo "== docker-guard (from $d)"
if [ "$DOCKER_UP" = 1 ]; then
	# The redirected-output cases crashed node (exit 134) before the launcher moved the caller's stdio.
	expect_ok "DK1 docker version into a file" "$d" 'docker version --format "{{.Client.Version}}" >"$TMPDIR/pi-e2e-dk.txt"; rc=$?; cat "$TMPDIR/pi-e2e-dk.txt"; rm -f "$TMPDIR/pi-e2e-dk.txt"; exit $rc'
	expect_ok "DK2 docker ps into a file" "$d" 'docker ps >"$TMPDIR/pi-e2e-dk.txt" 2>&1; rc=$?; rm -f "$TMPDIR/pi-e2e-dk.txt"; exit $rc'
	# Plain `docker run` is allowed on the Mac; a container that takes over the host is not.
	expect_refused "DK3 docker run --privileged refused" docker "privileged" "$d" 'docker run --rm --privileged alpine true'
	expect_refused "DK4 docker refusal into a file" docker "plugin" "$d" 'docker plugin install x >"$TMPDIR/pi-e2e-dk.txt" 2>&1; rc=$?; cat "$TMPDIR/pi-e2e-dk.txt"; rm -f "$TMPDIR/pi-e2e-dk.txt"; exit $rc'
fi

info "AC4 (missing/invalid allowlist), AC7 (Linux), AC21 PATCH/transfer/keys/hooks/collaborators, auth login/logout: unit tests only (live runs would change your setup or repos)"

echo "== deny side (nono-probe.sh --git-creds)"
if bash "$REPO_ROOT/scripts/nono-probe.sh" --git-creds --profile "$(profile_for "$d")" >"$WORK/probe.txt" 2>&1; then
	pass "nono-probe --git-creds ($(grep -c '^PASS' "$WORK/probe.txt") checks)"
else
	fail "nono-probe --git-creds: $(grep -E '^FAIL' "$WORK/probe.txt" | head -3 | tr '\n' ' ')"
fi

# The owner folder deny is proven at the kernel level: `nono why` on the rendered profile must answer
# DENIED (filesystem_deny) for a file inside the folder and for the owner.sock connect. `nono why` is a
# query, not a sandboxed run, so it runs directly here. The folder itself is never touched.
echo "== owner folder deny (nono why)"
OWNER_DIR="$HOME/.local/state/software-factory/owner"
owner_why() {
	local name=$1 out
	shift
	out=$(nono why --profile "$(profile_for "$d")" "$@" 2>&1)
	if printf '%s' "$out" | grep -q DENIED && printf '%s' "$out" | grep -q filesystem_deny; then
		pass "$name"
	else
		fail "$name (nono why did not answer DENIED/filesystem_deny): $(printf '%s' "$out" | tail -1 | cut -c1-200)"
	fi
}
owner_why "owner deny: a file inside the owner folder is denied (read)" --path "$OWNER_DIR/token" --op read
owner_why "owner deny: the owner.sock Unix-socket connect is denied" --unix-socket "$OWNER_DIR/owner.sock"

[ "$TOKEN_SEEN" = 1 ] && fail "a token pattern appeared in some output (redacted above)"
echo "== result: $PASSES PASS, $WARNS WARN, $FAILS FAIL, $SKIPS SKIP"
if [ "$FAILS" != 0 ]; then
	echo "E2E: $FAILS FAIL — nothing deployed"
	exit 1
fi
if [ "$DEPLOY" = 1 ]; then
	for f in bin/guard extensions/lib/sandbox-bash.ts extensions/sandbox-bash.ts extensions/read-boundary-guard.ts extensions/cmux-orchestrate.ts extensions/lib/cmux-orchestrate.ts nono/pi-bash.json \
		security/gh-guard-cli.ts security/gh-policy.ts security/git-write-allowlist.ts security/policy.ts \
		security/ssh-guard-cli.ts security/ssh-policy.ts security/guard-harness.ts security/glab-guard-cli.ts \
		security/docker-guard-cli.ts skills/cmux-orchestration/SKILL.md skills/sandboxed-bash/SKILL.md; do
		cp -p "$REPO_ROOT/.pi/$f" "$HOME/.pi/agent/$f" || { echo "E2E: 0 FAIL — deploy FAILED at $f"; exit 1; }
	done
	rm -rf "$HOME/.pi-e2e"
	if (cd "$REPO_ROOT" && npm run --silent smoke >"$WORK/smoke.txt" 2>&1); then
		echo "E2E: 0 FAIL — deployed, SMOKE OK"
	else
		echo "E2E: 0 FAIL — deployed, SMOKE FAILED: $(tail -2 "$WORK/smoke.txt" | tr '\n' ' ')"
		exit 1
	fi
else
	rm -rf "$HOME/.pi-e2e"
	echo "E2E: 0 FAIL — not deployed (pass --deploy)"
fi
