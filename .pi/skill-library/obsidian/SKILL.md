---
name: obsidian
description: Bundle of the official Obsidian agent skills. Writes Obsidian Flavored Markdown, Bases (.base), and JSON Canvas (.canvas) files; drives a running Obsidian app through the `obsidian` CLI; runs Sync and Publish headless with `ob`; extracts web pages to Markdown with Defuddle; renders Markdown templates with Knap. Use when the user names this skill or one of its sub-skills. Not for searching the vault by keyword (the auto-loaded obsidian-search skill does that without the app).
---

# Obsidian

This folder bundles seven upstream skills. Each sub-skill is self-contained. Pick the one that fits the task, read its `SKILL.md` in full, and read its references only when that file tells you to. Never load all seven.

| Task | Read |
| --- | --- |
| Write or edit a note: wikilinks, embeds, callouts, properties, tags | [skills/obsidian-markdown/SKILL.md](skills/obsidian-markdown/SKILL.md) |
| Database-like views of notes: `.base` files, filters, formulas, table/cards/kanban | [skills/obsidian-bases/SKILL.md](skills/obsidian-bases/SKILL.md) |
| Visual canvases, mind maps, flowcharts: `.canvas` files | [skills/json-canvas/SKILL.md](skills/json-canvas/SKILL.md) |
| Act on a running Obsidian app: notes, tasks, properties, plugin and theme dev | [skills/obsidian-cli/SKILL.md](skills/obsidian-cli/SKILL.md) |
| Obsidian Sync or Publish from a terminal, server, or CI (`ob`) | [skills/obsidian-headless/SKILL.md](skills/obsidian-headless/SKILL.md) |
| Clean Markdown from a web page (Defuddle CLI) | [skills/defuddle/SKILL.md](skills/defuddle/SKILL.md) |
| Render notes from templates plus JSON or CSV data (Knap CLI) | [skills/knap/SKILL.md](skills/knap/SKILL.md) |

A task can chain sub-skills, for example Defuddle output formatted by Knap into an Obsidian note. Read each sub-skill only when the chain reaches it.

Links inside a sub-skill (`references/...`) resolve against that sub-skill's own folder.
