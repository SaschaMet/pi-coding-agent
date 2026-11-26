# Sources

Read when you need a project file this method draws on. All paths are relative to the strapi-website repo root. The Obsidian vault is not a source for this method: everything binding from it has been copied into `voice.md`, `ai-slop.md`, `structure.md`, `persona.md` and the `befund` skill.

## Project files

| Path | What it holds |
|---|---|
| `saschametzger.com-audit/status-quo-<latest date>.md` | **Read this first for any section.** The newest status report: open operator decisions, what shipped, what is still open on the live site. `ls saschametzger.com-audit/status-quo-*` and take the newest. (`copy-open-decisions.md`, cited by older notes, no longer exists.) |
| `saschametzger.com-audit/helpful-content/<date>-live-audit.md` | The last helpful-content audit: operator items by ID (`TM1`, `AC1`, `AC3` …). Check whether a finding is already open there before raising it again. |
| `saschametzger.com-audit/competitors/<date>-copy-analysis.md` | Competitor copy, "what we can take" and "what not to copy". |
| `saschametzger.com-audit/ads/runs/<date>-status/overview.md` | Full live ad copy with character counts. Faster than querying the API for a copy comparison. |
| `saschametzger.com-audit/persona-2026-09-12.md` | The full persona with `[BELEGT]`/`[ANNAHME]` evidence tags and the validation plan. Authoritative over `~/.pi/agent/agents/copywriter/references/persona.md`. B8 (SEO as a finished project) was confirmed by the first customer interview and drives the Angebot's "Warum das laufend ist". |
| `saschametzger.com-audit/competitor-research-2026-08-01.md` | 15 competitors, price bands, customer complaints, deal-breakers, SERP volumes. Note: its €5.000 price is outdated; the site says €2.500. |
| `scripts/google_ads_overview.py --campaign-id 24249988709 --out FILE` | Live ad copy, read from the Google Ads API. **Check text against it** — the ads and the site contradicted each other on his Heilpraktiker status until 2026-09-12. |
