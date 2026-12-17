# pi updates the global install that sessions load packages from; the repo no longer
# bundles project packages, so the caller's directory does not matter.

# pi 1.x self-installs and links ~/.local/bin/pi; a plain npm install has only the npm-global binary.
_pi_real_bin() {
  if [[ -n $PI_REAL_BIN ]]; then print -r -- "$PI_REAL_BIN"
  elif [[ -x $HOME/.local/bin/pi ]]; then print -r -- "$HOME/.local/bin/pi"
  else print -r -- "$(npm prefix -g)/bin/pi"
  fi
}

piupdate() {
  local pi_bin="$(_pi_real_bin)"
  "$pi_bin" update "$@"
}
