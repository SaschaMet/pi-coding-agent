# Roster Workspace

Read only when the user explicitly asks for a separate tab and `.cmux/cmux.json` exists in the current directory.

**The user runs step 1, not the agent.** The `cmux_orchestrate` tool has no workspace verb, because a new workspace opens outside the caller's workspace and its sidebar group, and bash cannot reach the cmux socket. Hand the user the command below; they run it in their own terminal, outside the agent session. After they confirm, the agent continues with step 2. Use this recipe only when `.cmux/cmux.json` exists in the current directory (`test -f .cmux/cmux.json`). Otherwise use the split recipe in `SKILL.md`. `.cmux/cmux.json` is the single roster source (`commands[]` → named workspace layout, currently `pi Team`: 2 panes each running `npm run agent` on the implementation model from **Model roles** in `SYSTEM.md`). After editing it, the user runs `cmux config doctor` (validate, no socket needed) then `cmux reload-config`.

```text
# 1. USER, in their own terminal: extract the layout from the roster and boot it (workspace create has NO --json flag)
LAYOUT=$(node -e "const c=require('./.cmux/cmux.json'); \
  console.log(JSON.stringify(c.commands.find(k=>k.name==='pi Team').workspace.layout))")
cmux workspace create --name "pi-team" --cwd "$PWD" --layout "$LAYOUT"
```

2. Capture refs AFTER creation — never guess them. The agent calls `cmux_orchestrate {verb: "tree"}`: ground truth of every workspace, pane and surface with refs.
3. Label the workspace (color is runtime-only, not part of the layout JSON). The user runs `cmux workspace-action --action set-color --workspace <ref> --color Blue` in their own terminal; the tool has no verb for it.

Each roster surface auto-runs its `command` on open — the layout is the boot script.
