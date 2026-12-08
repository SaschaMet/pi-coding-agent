#!/bin/bash
# Set the promptCache TTL metadata (both tiers, 900 s) that pi's built-in
# cache warmer needs for the subscription providers (z.ai GLM and the
# claude-bridge Claude models) in ~/.pi/agent/models.json — for the HUMAN
# to run in a normal terminal, never inside a Pi session.
#
# Why this script exists: models.json holds plain-text API keys, so agents
# are denied the file (the deny stays). Pi's cache warmer only arms when a
# model declares a promptCache lifetime: the z.ai catalog declares none,
# and the claude-bridge models only get one through the repo's package
# patch plus these per-machine overrides. Without the metadata, long idle
# sessions re-bill their whole prompt on every return.
#
# Safety rules (same doctrine as scripts/model-field-set.ts):
#   - The file is never echoed: output prints only the modelOverrides
#     subtrees, never keys.
#   - No backup file on purpose: a models.json.bak in ~/.pi/agent is not in
#     the sync's exclusions, so a pull would import it into the repo and
#     could commit the keys. The printed "old" block is the undo record.
#   - jq validates the document before and after the edit; the write is a
#     temp file in the same directory followed by rename (atomic), and the
#     original file mode is preserved.
#   - Providers that do not exist are skipped (reported), except
#     claude-bridge: its models come from the bridge extension, so the
#     override section is created when missing.
#   - Idempotent: rerunning merges; --remove deletes exactly the keys this
#     script owns and leaves any other overrides alone (whole model entries
#     drop, so the compat from --cache-control goes with the promptCache).
#
# The --cache-control flag is a measured A/B experiment, not a fix: it also
# sets compat.cacheControlFormat "anthropic" on the glm models, which makes
# pi's openai-completions transport attach Anthropic-style cache_control
# markers to the request (system message content, last tool, last message).
# z.ai documents no such parameter for its OpenAI-compatible endpoint, so
# whether it honors the markers is unknown — compare cached_tokens and the
# Cache miss notices before/after. The claude-bridge models never get compat:
# the bridge is not an openai-completions API.
#
# Usage:
#   scripts/cache-warm-metadata.sh                 set/merge the TTL overrides
#   scripts/cache-warm-metadata.sh --cache-control  also set compat.cacheControlFormat
#                                                   on the glm models (A/B experiment)
#   scripts/cache-warm-metadata.sh --remove         undo (remove only this script's keys)
#   PI_MODELS_FILE=/path/to/file scripts/cache-warm-metadata.sh   tests / dry runs
set -euo pipefail

F="${PI_MODELS_FILE:-$HOME/.pi/agent/models.json}"
# The temp copy below holds the whole document, API keys included. Keep it
# private from the moment it exists and remove it on every exit path: under
# `set -e` a failed jq or chmod, or a Ctrl-C, would otherwise leave it on disk.
umask 077
trap 'rm -f "$F.tmp"' EXIT
REMOVE=0
CACHE_CONTROL=0
for ARG in "$@"; do
  case "$ARG" in
    --remove) REMOVE=1 ;;
    --cache-control) CACHE_CONTROL=1 ;;
    *) echo "usage: $0 [--cache-control] [--remove]" >&2; exit 2 ;;
  esac
done
[ -f "$F" ] || { echo "missing $F" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "jq is required" >&2; exit 1; }
jq empty "$F" || { echo "$F is not valid JSON" >&2; exit 1; }

# The z.ai catalog keys these as models; the bridge registers its models by id.
ZAI='{"glm-5.3":{"promptCache":{"short":900,"long":900}},"glm-5.4":{"promptCache":{"short":900,"long":900}}}'
BR='{"claude-opus-5-5":{"promptCache":{"short":900,"long":900}},"claude-fable-5-2":{"promptCache":{"short":900,"long":900}},"claude-sonnet-5-5":{"promptCache":{"short":900,"long":900}}}'
# One key is the whole experiment: pi merges the override's compat over the
# model's, so cacheControlFormat alone turns on the cache_control markers.
if [ "$CACHE_CONTROL" = "1" ]; then
  ZAI=$(jq -cn --argjson z "$ZAI" '$z | map_values(.compat = {cacheControlFormat: "anthropic"})')
fi

# GNU stat reads the mode with -c and BSD stat with -f. Trying -c first keeps
# Linux off the fallback: there `stat -f` prints file-system info and succeeds,
# so MODE would become junk, chmod would fail, and the temp file would survive.
MODE=$(stat -c %a "$F" 2>/dev/null || stat -f %Lp "$F")

show() {
  # Prints one provider's modelOverrides subtree — never keys.
  jq --arg p "$1" 'if .providers[$p] then {($p): (.providers[$p].modelOverrides // {})} else empty end' "$F"
}

echo "old modelOverrides:"
for P in zai zai-coding-cn claude-bridge; do show "$P"; done

apply() {
  P="$1" O="$2" CREATE="$3"
  if [ "$REMOVE" = "1" ]; then
    jq --arg p "$P" --argjson o "$O" '
      if .providers[$p] and .providers[$p].modelOverrides then
        .providers[$p].modelOverrides = (.providers[$p].modelOverrides
          | with_entries(select((.key | in($o)) | not)))
      else . end' "$F" > "$F.tmp"
  else
    jq --arg p "$P" --argjson o "$O" '
      .providers[$p] = (if .providers[$p]
        then (.providers[$p] + {modelOverrides: ((.providers[$p].modelOverrides // {}) + $o)})
        else {modelOverrides: $o} end)' "$F" > "$F.tmp"
  fi
  jq empty "$F.tmp" || { rm -f "$F.tmp"; echo "edit of $P would be invalid JSON" >&2; exit 1; }
  chmod "$MODE" "$F.tmp"
  mv "$F.tmp" "$F"
}

for P in zai zai-coding-cn; do
  if [ "$(jq --arg p "$P" '.providers // {} | has($p)' "$F")" = "true" ]; then
    apply "$P" "$ZAI" 0
  else
    echo "skipped $P: no such provider entry"
  fi
done
if [ "$(jq --arg p claude-bridge '.providers // {} | has($p)' "$F")" = "true" ] || [ "$REMOVE" = "0" ]; then
  apply claude-bridge "$BR" 1
else
  echo "skipped claude-bridge: no such provider entry"
fi

echo "new modelOverrides:"
for P in zai zai-coding-cn claude-bridge; do show "$P"; done
