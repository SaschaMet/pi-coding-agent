# Grilling Dossier Template

Use this structure for the dossier: write it before the first question (opening brief, triage, questions, the amendments the defaults would cause), then complete it as answers arrive and after the sign-off.

## Contents

- Compact variant
- Full table format
- Guidelines

The full table format below is the default — a normal session triages 15–20 findings and asks few questions;
the tables are what make the triage and the decisions traceable.

Use the compact variant only for genuinely small sessions of 0-3 questions:

```markdown
# Grilling Dossier: {Design/Plan Title}

> Mode: cards | browser | guarded | full · prepared by <worker|owner session> · Grill Status row <n>

## Opening Brief
- What this plan does: ...
- Why it is being done: ...
- What breaks if it is wrong: ...
- What I checked: ...
- Triage counts: <n> findings, <n> decisions, <n> default changes, <n> simplifications, <n> closed.

## Triage
- [Tier] [one-way door|reversible] finding -> Q<n> | D<n> | S<n> | closed (the line).

## What We Decided, In Plain Words
- The plan now does: ...
- The biggest thing that changed: ...
- Safe to implement: yes/no, and what blocks it.

## Questions Asked
- [Round N] [Tier] Question -> Answer / decision.

## Default Changes
- [Tier] Change to make by default, with reason.

## Simplifications
- [Tier] Element to delete or collapse, and what it was serving, or `None`.

## Risks Accepted
- Risk and user rationale, or `None`.

## Open Issues
- Issue and next step, or `None`.

## Sign-off
- What the message showed: ...
- Answer: Approve / Override <which and what it changed> — <date>.
```

Otherwise use the full table format:

```markdown
# Grilling Dossier: {Design/Plan Title}

> Date: {date}
> Mode: cards | browser | guarded | full · prepared by <worker|owner session> · Grill Status row <n>
> Scope: {one-line description of what was reviewed}

## Opening Brief

- **What this plan does:** <one sentence>
- **Why it is being done:** <one sentence>
- **What breaks if it is wrong:** <one sentence>
- **What I checked:** <files or systems, one line>
- **Triage counts:** <n> findings — <n> decisions (<n> one-way doors), <n> default changes, <n> simplifications, <n> closed

## Triage

> One row per finding. Route is `Q<n>` (a decision), `D<n>` (a default change), `S<n>` (a simplification) or `closed` (cite the line that closed it).

| # | Tier | Door | Finding | Route |
| --- | --- | --- | --- | --- |
| T1 | Critical | one-way door | ... | Q1 |

## What We Decided, In Plain Words

- **The plan now does:** <one sentence>
- **The biggest thing that changed:** <one sentence>
- **What we chose not to do:** <one sentence>
- **What is still open:** <one sentence, or "nothing">
- **Safe to implement:** <yes / no, and what blocks it>

## Questions Asked

> Each question is one full block, in the shape Step 5 of `SKILL.md` gives, under its round header. Under each block: `Depends on: Q<k>` and, for cards, the option table — `header`, the question, and each option's label, description and preview.

| #   | Round | Tier | Question | Why It Was Worth Asking |
| --- | ----- | ---- | -------- | ----------------------- |
| 1   | 1     | High | ...      | ...                     |
| 2   | ...   | ...  | ...      | ...                     |

## Answers Given

| #   | Question # | User Answer | Resulting Decision |
| --- | ---------- | ----------- | ------------------ |
| 1   | 1          | ...         | ...                |
| 2   | ...        | ...         | ...                |

> Empty until the answers arrive. A delegated answer is marked as the worker's and names the rejected option.

## Amendments to apply

> One `diff` block against the current document per change, captioned with the question or change that caused it — for every default change, simplification and answering option. Applied only after the sign-off.

## Default Changes

| #   | Tier | Change The AI Would Make By Default | Why No Question Was Needed |
| --- | ---- | ----------------------------------- | -------------------------- |
| 1   | High | ...                                 | ...                        |
| 2   | ...  | ...                                 | ...                        |

## Simplifications

| #   | Tier | Element To Delete Or Collapse | What It Was Serving | Reinstate When |
| --- | ---- | ----------------------------- | ------------------- | -------------- |
| 1   | High | ...                           | ...                 | ...            |

## Net Effect On Plan Size

One line: what this session added, what it removed. If it only added, say so.

## Risks Accepted

| #   | Risk | Tier                 | User's Reasoning |
| --- | ---- | -------------------- | ---------------- |
| 1   | ...  | Critical/High/Medium | ...              |

## Open Issues

| #   | Issue | Tier | Suggested Next Step |
| --- | ----- | ---- | ------------------- |
| 1   | ...   | ...  | ...                 |

## Sign-off

> Filled in after the sign-off.

- **What the message showed:** <the decisions, the plan, the diffs, the Definition of Done — one line each>
- **Answer:** Approve / Override <which, and what it changed> — <date>
- **Row written:** <the value>
```

## Guidelines

- **What We Decided, In Plain Words**: written to the eli5 rules — [../../eli5/SKILL.md](../../eli5/SKILL.md),
  section _Style rules_ (high-school level). One idea per line, no internal vocabulary.
  It is the only part of the dossier a reader can act on without reading tables, so it comes right after the
  triage and is never skipped. The tables are the audit trail; this block is the answer.
- **Triage**: every finding with its tier, its door tag and its route. The number of rows routed `Q<n>` equals the number of question blocks; a thin table means the hunt is not finished (`SKILL.md` Step 2).
- **Questions Asked**: List only the decisions, in the round they were asked.
- **Answers Given**: Map answers directly to the questions. Do not add unrelated commentary.
- **Default Changes**: This is where obvious best-practice actions go. Example: OpenAPI/Swagger for API docs when the plan changes an API and the repo does not specify another standard.
  Include CARDS defaults when architecture risks did not require a user decision: clarity, alignment, resilience, domain integrity, or separation.
- **Simplifications**: elements the plan should drop or collapse, per the ladder in `simplification.md`.
  `None` is a legitimate entry — an empty table on a large plan is not. Default Changes and Simplifications
  pull opposite ways on purpose; a summary with a full Default Changes table and an empty Simplifications
  one means the plan was only ever pressured to grow.
- **Risks Accepted**: The user explicitly acknowledged the risk and chose to proceed.
  Include their reasoning so the decision is auditable.
- **Open Issues**: Questions that could not be resolved in this session.
  Include a concrete next step (e.g., "benchmark under load", "check with security team").
- **Sign-off**: records what the one sign-off message showed and the answer. It replaces a next-steps list: the next step is the workflow's.
