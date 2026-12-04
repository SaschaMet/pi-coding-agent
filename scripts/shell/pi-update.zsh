# pi only updates project packages (.pi/npm) for the cwd it runs in, so
# always update from this repo: one run then covers global and project.
PI_CODING_AGENT_REPO="${${(%):-%x}:A:h:h:h}"

# pi 1.x self-installs and links ~/.local/bin/pi; a plain npm install has only the npm-global binary.
_pi_real_bin() {
  if [[ -n $PI_REAL_BIN ]]; then print -r -- "$PI_REAL_BIN"
  elif [[ -x $HOME/.local/bin/pi ]]; then print -r -- "$HOME/.local/bin/pi"
  else print -r -- "$(npm prefix -g)/bin/pi"
  fi
}

piupdate() {
  local pi_bin="$(_pi_real_bin)"
  (cd "$PI_CODING_AGENT_REPO" && "$pi_bin" update "$@")
}
