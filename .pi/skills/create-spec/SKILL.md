---
name: create-spec
description: Writes a verification-ready spec with scope, acceptance criteria, risks, rollback, and verification. Use when the user asks for a spec, design contract, acceptance criteria, or pre-coding requirements. The agent decides depth based on change size. Not for quick plans or when the user wants code now.
---

# Create Spec

Produce a spec document, not implementation code. Research first, then author a verification-ready contract that an AI coding agent can implement against.

**Important**: This is a spec-authoring skill. Do not write implementation code.

## Step 1 - Assess the change

Reason about the change's size and complexity. Do not default to the lighter option because it is easier.

**Assess:**
- How many files will change? (Including tests and docs.)
- How complex is the change? (Single behavior vs multiple interactions.)
- How risky is it? (Auth, schema, migrations, infra, public APIs.)
- How many modules does it touch? (Single module vs cross-module.)

**Decide:**
- **Small + well-understood** (roughly 5-7 files, clear scope, low risk): lighter document, research optional. Direct inspection is enough.
- **Large + risky + multi-module** (roughly 10+ files, unclear scope, high risk, or touches auth/schema/migrations): research mandatory, document more detailed.

The agent must explicitly reason about this decision, not just pick the lighter path.

## Step 2 - Research

**For bigger changes** (large, risky, or multi-module):

**MANDATORY GATE**: Do not proceed to Step 3 until a research document exists and is reviewed. Direct inspection alone is insufficient.

1. Check the spec's folder (`docs/specs/<name>/research-*.md`) and `docs/research/` first. If a research document already answers how this part of the codebase works, **read it and do not repeat the search** — cite it in the spec's Metadata back refs.
2. If no such document exists: **invoke `$research-codebase` skill now**, with output path `docs/specs/<name>/research-{topic}.md`.
3. If `graphify-out/graph.json` exists at the repository root, query graphify first for architecture, ownership boundaries, dependency paths, prior-art nodes, and cross-file relationships.

**For smaller changes** (small and well-understood):

1. If `graphify-out/graph.json` exists, query graphify for relevant communities, dependencies, and prior art.
2. Direct inspection of affected files is enough. No research document required.

## Step 3 - Build the spec contract

Use [references/spec-template.md](references/spec-template.md) as the output template.

### Document structure

**Human part (top — everything needed to approve):**

1. **TLDR** — what, why, how, what could break, how we'll know it worked
2. **Intent / Goal** — the problem this solves
3. **The Way** — high-level mechanism, real terms defined once
4. **Architecture & Diagrams** — before/after flows, blast radius (if relevant)
5. **Changes at a Glance** — diff previews, one caption per change
6. **Scope** — modify, forbid, out of scope
7. **Risks & Rollback** — failure modes, recovery, one-way doors
8. **Open Questions** — decisions needed, each with a recommended answer
9. **Definition of Done** — traceability: intent → criteria → verification

**AI part (bottom — the implementer's contract):**

10. **Acceptance Criteria** — Given/When/Then, each with a verification command. Includes performance, accessibility, coverage, complexity, regression surface — all as criteria with commands.
11. **Execution Steps** — vertical slices, each independently runnable/demoable. Ordered contract → consumer → wiring → schema → logic.
12. **Invariants & Contracts** — org/domain rules, CARDS constraints
13. **Architecture Impact & Data Flow** — detailed dependency table, changed flows
14. **Manual Verification Checklist** — what a human checks
15. **Handoff** — implementation notes, escalation triggers

**Then:**
- Amendments
- AI-Notes

### Execution steps must be vertical slices

Every execution step must be independently runnable and demoable. A step that cannot be verified until a later step lands is not a step.

Default slice order for a feature that spans layers:

1. Define the contract (endpoint, signature, type) and serve mock data — verifiable with `curl` or a unit test.
2. Build the consumer against the mock — verifiable in the browser or CLI.
3. Wire the contract to the real service layer.
4. Add schema/migration changes.
5. Add business logic and error handling.

Forbidden: ordering steps by stack layer — all migrations, then all services, then the API, then the UI. That produces nothing observable until the end, which is where expensive rework hides.

### Verify beyond the acceptance criteria

Acceptance criteria are written by a human and describe the task they asked for. They are not a proof that the result is good. Before writing them, decide what else has to hold, and give each one a command or a check that proves it:

- **Performance** — a budget, not a feeling: a latency or throughput number, measured by a command.
- **Accessibility** — the standard the surface must meet, checked by a tool, not by eye.
- **Coverage** — which paths must be exercised, and the floor that proves it.
- **Complexity** — a ceiling on how hard the code is allowed to be, measured by the linter.
- **Regression surface** — what must not change, and the test that would catch it changing.

Write these as criteria too, with their own verification command. A criterion with no command is an opinion. When the target is measurable and worth iterating on, [../hill-climb/SKILL.md](../hill-climb/SKILL.md) drives it in rounds until every target is met; name it in the spec when the work needs it.

### Spec quality requirements

- Prefer concrete, testable language over ambiguous wording.
- **The last Execution Step updates docs and the changelog.** It updates every doc and example the change makes stale (`README.md`, `docs/`, `AGENTS.md` files, skills) and adds one changelog entry. First look for the repo's own convention: a `CHANGELOG*`, `HISTORY*`, or `NEWS*` file, a `.changeset/` folder, or a changelog rule in `AGENTS.md` or `CONTRIBUTING.md`; any hit wins. With none, the entry goes into a new root `CHANGELOG.md`: a `## YYYY-MM-DD` heading, then `- <area>: <what changed>`. The new file gets its own diff preview in Changes at a Glance, so the human can drop it at approval. When no doc is stale, the step says so and names the grep that proved it.
- **Every change has a diff preview** in Changes at a Glance: one `diff` block per file per step, captioned `Step N — path — what changes`, real path in a `@@ path` line, up to 3 context lines, at most 40 lines per file; past 40 lines, the key hunks and a one-line list of the rest. No preview needs a one-line reason (new file over 40 lines, generated code, binary). The preview is a sketch, not the contract: if the shipped code behaves differently, the implementer adds a `decision` AI-Note.
- Include exact paths, API names, and expected outputs.
- Grade outcomes, not implementation paths: acceptance criteria should describe observable behavior.
- Mark any irreversible change as a one-way door.
- Add escalation triggers for sensitive changes.
- Encode CARDS constraints as verifiable implementation guardrails when the change touches architecture or domain logic.
- If uncertainty remains, capture it in `Open Questions / Deferred Decisions`.
- **Every open question carries a recommended answer**: the option you would take, and what happens if the user picks otherwise. An open question without one forces the user to decide from scratch, which is the work the spec was supposed to have done. With one, they can approve the whole list by accepting the defaults. State the recommendation even when you are unsure — name the assumption it rests on instead of withholding it.

### References to other skills

In the Handoff section, add brief guidance:

- "If this change involves measurable targets, consider `$hill-climb`"
- "If this change adds new code, follow `$add-coding-standard` conventions"
- "This change will be reviewed with `$code-review`"

For details on which models to use for each role (research, adversarial, review, implementation), see `~/.pi/agent/model-roles.json`.

## Step 4 - Adversarial review

Spawn an `adversarial` agent on the spec before the grill.

1. Give the agent the spec document and the files it changes.
2. The agent judges the spec for duplication, DRY, KISS, architecture, performance, and code shape.
3. Save the report verbatim as `adversarial-<YYYY-MM-DD>.md` in the spec folder.
4. Fix accepted findings in the spec; carry the rest, each with your reason, into the grill.

## Step 5 - Run the quality gate

Validate against [references/spec-quality-checklist.md](references/spec-quality-checklist.md) before finalizing.

If a check fails, fix the spec instead of adding narrative explanation.

## Step 6 - Deliver and handoff

1. Write or update the spec file to `docs/specs/<name>/spec-<name>.md`.
2. Keep implementation out of scope. Do not write implementation code from this skill.
3. Include a concise handoff for coding and verification agents. Its blocked line stays `Blocked: see gate`.
4. If the Grill Status table's latest row is not `done <date>` or `overridden <date>: <reason>`, the handoff must state: "Implementation is blocked until the grill-me session records a done row (or a recorded override) in the Grill Status table."

## Artifact folder

Each spec owns one folder: `docs/specs/<name>/`. `<name>` is kebab-case and is the same in the folder and the main file. Every file made for that document goes into its folder:

| Artifact | File in the folder |
| --- | --- |
| Main spec | `spec-<name>.md` |
| Research for this document | `research-<topic>.md` |
| Grill dossier and summary | `grill-summary-<row>.md` — written before the first question, completed after the sign-off (`<row>` = Grill Status row number) |
| Code review | `code-review-<YYYY-MM-DD>.md` (second run on the same day: `-2`, …) |
| Adversarial report | `adversarial-<YYYY-MM-DD>.md` (second run on the same day: `-2`, …) |
| Sub-plan | `sub-plan-<topic>.md` |
| Visual diff page | `visual-diff-<YYYY-MM-DD>.html` (copy of the run's `visual-diff.html`) |
| Worker or subagent report | `reports/<task>.md` (copy of `$TMPDIR/pi-reports/<task>.md`) |

- Only the main file starts with `spec-`. The write guard arms itself from any such file, so other files must never use that prefix.
- Old flat documents (`docs/specs/spec-*.md`) stay where they are. Their artifacts follow the same names, in a `docs/specs/<name>/` folder next to them.
- Research done before any spec exists stays in `docs/research/research-<topic>.md`.
- Workers and subagents never write into a document folder. The owner session copies their reports.

## Gotchas

- Criterion IDs (`AC1`), finding IDs, and the document's own path stay in the document. Tell implementers not to copy them into code comments or test names: the document is not committed, so those references would point to nothing.
- Update an existing relevant spec in place when one exists; do not create a duplicate.
- A spec is not a codebase tour. Use graphify to find relevant relationships when useful, then cite only the specific paths, contracts, or boundaries the implementer needs.
- Keep open questions separate from approved requirements so implementers do not treat guesses as scope.
- If any open question or deferred decision remains, the spec must explicitly block implementation until the user answers it. Do not let an implementation agent start work from assumptions.

## References

- [references/spec-template.md](references/spec-template.md) - output format.
- [references/spec-quality-checklist.md](references/spec-quality-checklist.md) - validation gate.
- [../hill-climb/SKILL.md](../hill-climb/SKILL.md) - drives a measurable target in rounds until every target is met.
- [../research-codebase/SKILL.md](../research-codebase/SKILL.md) - produces the research document this spec builds on.
- [../research-codebase/references/research-checklist.md](../research-codebase/references/research-checklist.md) - repository discovery checklist.
- [../code-review/SKILL.md](../code-review/SKILL.md) - review standards for the implementation.