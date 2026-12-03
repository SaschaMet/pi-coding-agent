# Implementation Workflow (Checklist)

- Re-read volatile files immediately before editing (especially files touched by tests, generated outputs, or active parallel work).
- Treat screenshots as inspiration only; implement against verified requirements in task text, tests, and source docs.
- Call out terminal-dependent behavior (shell, TTY, keybindings, ANSI, interactive prompts) and validate in the target environment.
- Preserve editor affordances:
  - keep shortcuts/keybindings behavior unchanged unless explicitly requested,
  - keep cursor/focus/selection flows predictable,
  - keep status/help text and error surfaces clear.
- Use this harness's real tool names in skill docs and tasks: `read`, `edit`, `write`, `bash` (plus `grep`/`find`/`ls` for search), and the stack tools `run_outside_sandbox`, `git_worktree`, `sandbox_grant` when the task needs them. Foreign tool names (`apply_patch`, `shell_command`, `update_plan`) do not exist here — rewrite the text around the real names instead of translating them.
