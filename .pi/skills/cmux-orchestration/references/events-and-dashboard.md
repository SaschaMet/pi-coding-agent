# Events and Dashboard

Read when many workers run long (push events instead of polling) or to show status in the cmux sidebar.

**Both are human-run.** The cmux socket is closed to bash and the `cmux_orchestrate` tool has no verb for the events stream or the dashboard commands. An agent uses `wait` (it returns on a signal, a prompt, a sandbox stop, or idle) and `read-screen` instead. The commands below are for the user's own terminal, outside the agent session; hand them over when the user wants a live feed.

**Event-driven (push, not poll), user terminal:**

```text
cmux events --name agent.hook --name notification.created --reconnect \
  --cursor-file "$TMPDIR/cmux-fleet.seq" | while read -r evt; do
    SURF=$(printf '%s' "$evt" | jq -r '.surface_id // empty')
    cmux read-screen --surface "$SURF" --scrollback --lines 40    # event = doorbell, read the details
  done
```

Event payloads redact titles/bodies (privacy doorbell: ids + lengths only). Other event names: `surface.created`, `surface.closed`, `workspace.created`.

**Dashboard, user terminal:** `cmux set-status build "running" --workspace <ref> --color "#ff9500"` · `cmux set-progress 0.4 --label "Building"` · `cmux log --workspace <ref> --level info -- "msg"` · `cmux top --format tsv` (per-surface CPU/mem) · `cmux notify --title .. --body ..` for desktop alerts. The `cmux-status` extension already keeps the sidebar pills current for every pi session.
