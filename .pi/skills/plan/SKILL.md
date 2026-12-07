---
name: plan
description: Writes a repo-researched plan or spec before coding. A light plan for small changes (1-3 files, one behavior) or a full spec for larger work, with scope, acceptance criteria, risks, rollback, and verification. Use when the user asks to plan, spec, or design a change, or states pre-coding requirements, including "plan this" for multi-file or multi-module work. Not for writing code or when the user wants code now.
---

# Plan

Produce a plan or spec document, not implementation code. Research first, then author a verification-ready document an AI coding agent can implement against.

**Important**: This is a document-authoring skill. Do not write implementation code.

## Step 1 - Size

Pick the size first; it decides the template and which sections apply.

- **1 to 3 files and one behaviour** → the plan template: [references/plan-template.md](references/plan-template.md).
- **More than 3 files, multiple modules, or a design contract** → the spec template: [references/spec-template.md](references/spec-template.md).

If a plan grows past 3 files or one behaviour while you build it, switch to the spec template.

Size guidance (specs):

- **Small** — single behavior, 1-2 files, tight criteria. Scope + criteria + verification only. No design sections. Roughly the class of work that can be one-shot with light feedback; do not over-specify it.
- **Medium** — 2-5 files, edge cases, integration touch points. Adds **Architecture Impact**: before/after data flow and blast radius.
- **Large** — cross-module, API/schema updates, stronger rollback plan. Same sections as Medium. Architecture Impact lists every changed flow and dependency, and rollback covers each risky step.
- **Epic** — split into multiple specs by subsystem, each sized on its own.

## Step 2 - Research

Check the document's folder (`docs/specs/<name>/research-*.md`, `docs/plans/<name>/research-*.md`) and `docs/research/` first. If a research document already answers how this part of the codebase works, **read it and do not repeat the search** — cite it in the document's Metadata back refs. Research is expensive; re-deriving it is waste.

Research when the change touches code you have not read: entry points unknown, call paths untraced, or the closest existing implementation not yet found. Skip it for a single named file or a plain symbol lookup.

When you research:

- Delegate the searching to the `research` role agent for file discovery, call-path tracing, and summarization. Give it the specific question; keep only its returned summary. If you are yourself a subagent, search directly; do not spawn another.
- graphify: SYSTEM.md workflow step 1.
- Work through [references/research-checklist.md](references/research-checklist.md).
- Output: `docs/specs/<name>/research-<topic>.md` or `docs/plans/<name>/research-<topic>.md` when the research serves this document; otherwise `docs/research/research-<topic>.md`. Update an existing document in place when one covers the same question; do not create a near-duplicate.
- Every claim carries a `path/to/file.ts:42` citation. A claim with no citation is an unknown, not a finding. Trace the real entry point and call path, not the plausible one, and name the closest existing implementation — it is the style guide for whatever comes next.
- Write the document with [references/research-doc-template.md](references/research-doc-template.md): Question, Answer, Entry points, Call paths and information flow, Prior art, Conventions and verification surface, Unknowns and risks, and Resumption state (end goal, approach, steps completed, current blockers — never empty; it is what lets a fresh session pick this up without re-reading everything).

## Step 3 - Build

Use the template Step 1 chose. Both templates share the mandatory sections, in this order:

- **Metadata** (after the header, before Grill Status): `Created`, `Commits`, `Back refs`. Rules are in the template blockquote.
- **Grill Status table** (before section 1): the grill-completion readiness gate — initial row `Not run`; the grill-me session writes `done <date>` only after the user's explicit confirmation; a document whose latest row is not `done <date>` or `overridden <date>: <reason>` is not ready for implementation.
- **TLDR** (after Grill Status, before Changes at a Glance): the summary for humans and stakeholders, at high-school level ([../eli5/SKILL.md](../eli5/SKILL.md), section _Style rules_). It holds: what and why, how it works, one line per Change or Execution Step (what happens — why — how we check it), what could break, how we will know it worked, and one line per open decision or open question with the recommended answer. The lines match the body sections one to one. As short as the change allows, enough to decide. The user reads this to approve the document. It does not count toward the line limit.
- **Changes at a Glance** (after TLDR, before section 1): every diff preview and the optional diagram, one caption line per diff. This section and the TLDR are the part the user reads to approve; the numbered sections stay fully detailed and are the implementer's contract.
- **Amendments** and **AI-Notes**, last, with the template's rules blockquotes. Changes and steps carry status markers (`[ ]`, `[wip]`, `[x]`, `[f]`).

Rules:

- **Every change has a diff preview** in Changes at a Glance: one `diff` block per file per change, captioned `Change N — path — what changes` (plans) or `Step N — path — what changes` (specs), real path in a `@@ path` line, up to 3 context lines, at most 40 lines per file; past 40 lines, the key hunks and a one-line list of the rest. No preview needs a one-line reason (new file over 40 lines, generated code, binary). The preview is a sketch, not the contract: if the shipped code behaves differently, the implementer adds a `decision` AI-Note.
- **Every open question or decision left to the user carries a recommended answer**: the option you would take, what changes if the user picks otherwise, and the assumption it rests on when you are unsure. An open question without one forces the user to decide from scratch, which is the work the document was supposed to have done. With one, they can approve the whole list by accepting the defaults.
- **Specs: execution steps are vertical slices.** Every step must be independently runnable and demoable; a step that cannot be verified until a later step lands is not a step. Order slices: contract + mock data, consumer against the mock, wire to the real service, schema/migrations, business logic. Forbidden: ordering by stack layer — that produces nothing observable until the end, which is where expensive rework hides.
- **Plans stay under 150 lines**, not counting TLDR, Metadata, Amendments, and AI-Notes. No BDD, no CARDS. A diagram is optional, only when a flow changes, and lives only in Changes at a Glance.
- Prefer concrete, testable language over ambiguous wording. Grade outcomes, not implementation paths. Mark any irreversible change as a one-way door and note the rollback path.
- Keep open questions separate from approved requirements so implementers do not treat guesses as scope. If any open question or deferred decision remains, the document must explicitly block implementation until the user answers it.

### Plan body sections

1. **What & Why**: one-liner.
2. **Scope**: modify, forbid, out of scope. Scope must be minimal (1-3 files).
3. **Changes**: checklist of file-level changes, each naming the exact file.
4. **Tests**: what to add or run. Every change has a corresponding test or verification step.
5. **Verification**: automated + manual steps.
6. **Risks & Rollback**: failure modes and recovery. If the change adds state that persists across events or runs, include a state table: states, the event for each transition, the reset event, and what happens when an expected event never arrives.
7. **Done When**: traceability checklist.

No vague criteria (`fast`, `better`, `clean`). If the change is irreversible, note the rollback path.

### Spec body sections

1. **Intent**: what and why.
2. **Scope**: `modify` (files allowed to change), `call` (external systems allowed to be invoked), `forbid` (explicitly off-limits), and an explicit out-of-scope list.
3. **Acceptance Criteria**: objectively verifiable checklist. Each behavioral criterion is written once as `Given / When / Then`; static checks stay one line. Every criterion names how it is verified: the command that runs it, or the manual check a human performs.
4. **Execution Steps**: implementation sequence and file targets, ordered as vertical slices (above).
5. **Invariants and Contracts**: org/domain rules that always apply, plus an optional `CARDS` line per point when it adds a constraint.
6. **Architecture Impact & Data Flow Changes**: changed flows table, and blast radius with the dependency table; the before/after diagrams sit in Changes at a Glance. Required for Medium+ specs. Omit for Small.
7. **Manual Verification Checklist**: what a human checks; automated checks live in the steps.
8. **Risks, One-Way Doors, Rollback**: failure modes and recovery, with the same state-table rule as plans.
9. **Definition of Done**: traceability from intent to criteria to verification.
10. **Open Questions / Deferred Decisions**: unresolved decisions separated from requirements, each with a recommended answer.
11. **Handoff**: implementation, verification, and escalation notes.

Include exact paths, API names, and expected outputs. Add escalation triggers for sensitive changes. Encode CARDS constraints as verifiable implementation guardrails when the change touches architecture or domain logic. Keep the gate block below the title; it is the only place that blocks implementation, for open questions and for an unfinished grill.

Never omit rollback for high-risk or one-way changes, and always include a consolidated manual verification checklist.

## Step 4 - Quality gate

Validate against [references/plan-quality-checklist.md](references/plan-quality-checklist.md) (plan) or [references/spec-quality-checklist.md](references/spec-quality-checklist.md) (spec) before finalizing.

If a check fails, fix the document instead of adding narrative explanation.

## Step 5 - Deliver and render

1. Write the document to `docs/plans/<name>/plan-<name>.md` or `docs/specs/<name>/spec-<name>.md`. `<name>` is kebab-case and is the same in the folder and the main file. Every other file made for that document goes into the same folder (see **Artifact folder**).
2. Keep implementation out of scope. Do not write implementation code.
3. Include a one-line handoff: which files to change and which tests to run. Its blocked line stays `Blocked: see gate`.
4. If the Grill Status table's latest row is not `done <date>` or `overridden <date>: <reason>`, the handoff must state: "Implementation is blocked until the grill-me session records a done row (or a recorded override) in the Grill Status table."
5. Render the page: `node <skill-dir>/scripts/plan-view.mjs render docs/{plans,specs}/<name>/<file>.md`, where `<skill-dir>` is the folder of this file. Run it from the repository root. Add `--no-open` when no human watches (subagents, cmux workers, CI). Give the user the printed page path.

Render rules (the script):

- Paths are checked after resolving symlinks. Only files directly in `docs/plans/` or `docs/specs/`, or one folder below them, render. The page is written as `<doc>.html` next to the `.md`; stdout is its absolute path. Without `--no-open`, the page opens in the browser.
- Render again after every edit to the `.md`; the page never updates by itself. The markdown stays the only source of truth.
- Exit codes: `0` — page written (malformed AI-Notes entries still render, marked "unparsed", with one `warning:` line each on stderr). `2` — bad arguments, a rejected path, or invalid diagram references; stderr lists every problem and the previous page stays untouched.
- Diagrams: a line that holds only a diagram reference (`![caption](<doc>.assets/<id>.<type>.json)`) embeds an archify diagram. The JSON file sits directly in `<doc>.assets/`, named `<id>.<type>.json`, `<type>` one of `architecture`, `workflow`, `sequence`, `dataflow`, `lifecycle`; each `<id>` is used once per document. The script runs `archify validate` then `archify render` and embeds the result in a sandboxed iframe. For the JSON format, run `node <skill-library>/archify/bin/archify.mjs guide`, where `<skill-library>` is `../../skill-library` from `<skill-dir>`. Other images and Mermaid blocks stay text.

## Artifact folder

Each spec or plan owns one folder: `docs/specs/<name>/` or `docs/plans/<name>/`. Every file made for that document goes into its folder:

| Artifact | File in the folder |
| --- | --- |
| Main spec / plan | `spec-<name>.md` / `plan-<name>.md` (the render adds `.html` and `.assets/`) |
| Research for this document | `research-<topic>.md` |
| Grill summary | `grill-summary-<row>.md` (`<row>` = Grill Status row number) |
| Code review | `code-review-<YYYY-MM-DD>.md` (second run on the same day: `-2`, …) |
| Sub-plan | `sub-plan-<topic>.md` |
| Visual diff page | `visual-diff-<YYYY-MM-DD>.html` (copy of the run's `visual-diff.html`) |
| Worker or subagent report | `reports/<task>.md` (copy of `$TMPDIR/pi-reports/<task>.md`) |

- Only the main file starts with `spec-` or `plan-`. The write guard arms itself from any such file, so other files must never use those prefixes.
- Old flat documents (`docs/specs/spec-*.md`, `docs/plans/plan-*.md`) stay where they are. Their artifacts follow the same names, in a `docs/specs/<name>/` folder next to them.
- Research done before any spec exists stays in `docs/research/research-<topic>.md`.
- Workers and subagents never write into a document folder. The owner session copies their reports.

## Gotchas

- Criterion IDs (`AC1`), finding IDs, and the document's own path stay in the document. Tell implementers not to copy them into code comments or test names: the document is not committed, so those references would point to nothing.
- Update an existing relevant spec or plan in place when one exists; do not create a duplicate.
- A spec is not a codebase tour. Cite only the specific paths, contracts, or boundaries the implementer needs.
- An unverified guess recorded as a finding is the most expensive thing this skill can produce. Put it under Unknowns. Do not resolve open questions by assumption.
- Do not let the document drift into design during research: "here is how it works" is research; "here is what we should build" is the spec.
- A render failure does not fail an implementation step. Fix the diagram once; if the render still fails, add a `gotcha` AI-Note, name the failure in the step report, and continue.
- The rendered page loads nothing from the network. Links to `http(s)` and relative paths work; other link schemes render as text.

## References

- [references/plan-template.md](references/plan-template.md) - plan output format.
- [references/plan-quality-checklist.md](references/plan-quality-checklist.md) - plan validation gate.
- [references/spec-template.md](references/spec-template.md) - spec output format.
- [references/spec-quality-checklist.md](references/spec-quality-checklist.md) - spec validation gate.
- [references/research-checklist.md](references/research-checklist.md) - repository discovery checklist.
- [references/research-doc-template.md](references/research-doc-template.md) - research document format.