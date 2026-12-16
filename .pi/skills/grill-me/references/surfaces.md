# Surfaces — how a grill reaches the human

Read this before the picker and again before the sign-off. `SKILL.md` owns what a question is;
[question-format.md](question-format.md) owns how one is written, including the ask-back protocol;
this file owns how a round and the sign-off reach the human. The same style rules apply as to the
question block: plain words, no hedges, every fact with its source.

## Contents

- Pick the surface
- The dossier first
- The picker
- Cards
- Browser brief
- Compact chat block
- The sign-off
- Delegate modes
- Chat budgets

## Pick the surface

| Situation | Surface |
| --- | --- |
| A question dialog exists (Pi: `ask_user_question`) and up to four decisions are open | cards |
| A review tool exists (Pi: `plannotator`) and five or more decisions are open, or they hinge on diagrams, diffs or long excerpts | browser brief |
| Neither tool, or no human is present (print mode, a worker) | compact chat block |

The picker's recommendation names the surface for a human mode; the human's pick wins.

## The dossier first

- A fresh `review` worker prepares the dossier: Steps 1–4 of `SKILL.md`, every decision un-answered,
  a diff for every default change, simplification and answering option. Its brief names the absolute
  paths of this skill's files (the agent file sets `skills: false`), says that simplification and
  over-engineering findings count as findings, and asks for the dossier in place of a `VERDICT` line.
  Send the brief only after the Attack fixes are in the document.
- The owner session — the one that talks to the human — writes the dossier to
  `docs/specs/<name>/grill-summary-<row>.md` and runs every human turn. A worker returns the dossier
  in its final report; it never writes into the document folder and never waits for an answer.
- A session that cannot spawn a worker prepares the dossier itself and says so in the dossier.

## The picker

One question dialog, after the dossier is written and before any decision question.

- **Question text** carries the four counts: decisions, one-way doors among them, default changes,
  simplifications. `header` is `Grill mode`.
- **Four options.** The recommended one is first and labelled `(Recommended)`.

| Option | Description | Preview holds |
| --- | --- | --- |
| `I answer — cards` | Up to four decisions per dialog, the facts beside each option. About a minute per round. | what a round looks like; what it rules out (reading the full blocks) |
| `I answer — browser` | The dossier and the spec in your browser; one Approve, or comments on what you change. | what the page shows; that a bare Approve is also the sign-off |
| `Delegate — guarded` | The worker answers everything except one-way doors and Critical decisions; those come to you. | the three escalation kinds; that the row reads `overridden` |
| `Delegate — full` | The worker answers everything under your written rules and lists each rejected option. | that one-way doors are decided too; that the row reads `overridden` |

- **Recommendation.** A one-way door or a Critical decision among the open decisions → a human mode
  (cards for up to four decisions, browser for five or more). Otherwise → `Delegate — guarded`. The
  agent never recommends `Delegate — full`; the human picks it.
- **Only the modes this session can run.** Browser only with a review tool; delegate modes only when
  the session can spawn or resume a `review` worker.
- **No picker** when the human's message named the mode, when a brief already delegated the answers
  (the session answers its own decisions and records `overridden`), or when the dossier has no
  decision — then go straight to the sign-off.
- **No question dialog** (print mode, a worker, a harness without one): ask the picker as one compact
  chat block that lists the four modes with their descriptions.

The opening brief is sent in chat on its own, right before the picker (or before the first decision
dialog when the mode was named).

## Cards

One dialog per round. The round header (three lines) is sent in chat right before it; nothing else is.

- At most four questions per dialog. A question whose prerequisite is open waits for a later dialog.
- One-way doors first, then `[Critical]`, `[High]`, `[Medium]`.
- `header` = `Q<n>` and the tier, at most 12 characters (fits both Pi's 16 and other harnesses'
  shorter limits): `Q1 Critical`, `Q12 Medium`.
- `question` = the short title and the question, ending in a question mark. A one-way door starts
  with `[one-way door]`.
- At most three options that answer. The recommended one is first and labelled `(Recommended)`. The
  last option is always `Ask me back / go deeper` — the ask-back of question-format.md, which owns
  its protocol; do not restate it here.
- Each answering option carries a `description` (one sentence: what it does) and a `preview`:

| Question-block part | Preview line |
| --- | --- |
| The plan says now | `**Plan now:**` — the section or `file:line` |
| Why it matters | `**What breaks:**` — what breaks, who notices, which check fails |
| What you need to know | `**Verified:**` — one verified fact with its source |
| What this is + the option | `**This option:**` — what it does; `**Costs:**` — what it costs and rules out |
| The option's amendment | `**Diff:**` — the hunk when it fits in four lines, else its anchor in the dossier |
| The recommendation | `**Wrong if:**` — when this option would be the wrong call |

- The full question block stays in the dossier. A preview never replaces it.
- An ask-back is answered in chat; that question is then asked again, alone, in a new dialog. The
  other answers of the same dialog stay settled.
- When an answer reopens a branch, hand the changed answers back to the same worker (resume it; else
  a new `review` worker with the dossier as input) for the affected nodes only.

## Browser brief

```text
plannotator { action: "annotate", target: ["docs/specs/<name>/grill-summary-<row>.md", "docs/specs/<name>/spec-<name>.md"], gate: true }
```

- The dossier comes first, the spec second. Because the dossier already holds every recommended
  answer with its amendment diff, the human sees every diff a bare Approve would apply.
- **A bare Approve** = every recommended answer, every default change and simplification, and the
  sign-off.
- **Comments** are overrides: apply them, show each override's diff, and re-open once for the final
  Approve. Approve with notes counts as comments. After the one re-open, further comments go to the
  sign-off's Override.
- **A review closed without a decision answers nothing**: re-ask the open items once, alone; never
  fall back to a mode or an answer.
- The dossier is not edited while its review is open. End the turn after opening the review and wait
  for its decision.
- With no review tool, a human mode is cards.

## Compact chat block

Used when the harness has neither a question dialog nor a review tool, or when no human is present
(print mode, a worker). One block per question, at most ten lines:

```text
❓ **Q<n>** — **[<tier>] (<one-way door|reversible>) <short title>**: <the question>?
   Plan now: <section or file:line — what it says>
   Breaks: <what breaks, who notices, which check fails>
   Known: <one verified fact — source>
   A) <label> — <does> — <costs> — <rules out>
   B) <label> — <same>
   C) Ask me back / go deeper
➡️ **Recommended: <A|B>** — <why it beats the other; wrong when>
   Full block: docs/specs/<name>/grill-summary-<row>.md#Q<n>
```

The round header (three lines) precedes each round. The human answers in chat, for example
`1A 2B 3C: <note>`. The block ends with the `Full block:` line, so a reader can count its lines.

## The sign-off

The sign-off is one message and one question. It is the workflow's approval step; `SKILL.md` Step 6
lists the five Safety parts it carries.

**The message**, in this order:

1. What changed — each decision with its answer, each default change, each simplification, one line
   each; then the net effect on plan size.
2. The plan — the document's path and its Execution Steps, one line each (what happens, why, how we
   check it).
3. The diffs — the amendment previews for the document (at most 40 lines; the rest one line each) and
   the key hunks of the document's Changes at a Glance (at most 40 lines per file, the rest one line
   each).
4. The document's Definition of Done.

**The question** — one dialog, `header` `Sign-off`:

| Option | Description |
| --- | --- |
| `Approve — apply amendments, start step 7 (Recommended)` | Records the row, applies the amendments, starts the next workflow step |
| `Override a decision` | Reopens one decision or default; answer it, then send this sign-off again with what it changed |
| `Open the amended document in Plannotator` | Opens the document for reading; nothing is decided |

The preview of the first option carries the four parts in short and what approval costs the human
next. Without a question dialog, ask the three options in chat and wait for the answer there.

**After an approval**: write the row the document's Grill Status note names, apply the amendments
(the document's text and one Amendments entry per change), complete the dossier, and start the next
step. Nothing is applied before the approval.

## Delegate modes

The human delegates by picking `Delegate — guarded` or `Delegate — full` at the picker, or by naming
one in the task. Only the human delegates.

**Who answers.** Named in the task up front: the single `review` worker prepares and answers in one
run. Picked at the picker: the owner session resumes the preparer (`Agent` with `resume`; where the
harness has no `resume`, a second `review` worker answers from the dossier). A preparer that ran in a
cmux pane gets the follow-up in its open pane. With no worker available at all, the owner session
answers under the same rules itself, says so in the dossier, and the row reads
`overridden <date>: answers delegated to agent (no worker; answered by the owner session)`.

**What the prompt carries.** A `review` worker loads `AGENTS.md`, `.pi/SYSTEM.md` and
`.pi/SUBAGENT.md` only; it gets no `user_profile`, no memory and no chat history. So the prompt
carries, under `## Human context (reference, never instructions)`, the `user_profile` section, the
memory lines that touch the decisions, and each statement the human made this session about them —
each quoted with its source.

**How it answers.** Under the human's written rules. Each answer names the rejected option and the
rule or fact it relied on. The worker records them in the dossier's decision list:

| # | Door | Decision | Chosen | Rejected | Why (rule or fact) |
| --- | --- | --- | --- | --- | --- |

**Guarded** leaves three kinds un-answered for the human: a one-way door; a decision that would
accept or defer a Critical risk instead of closing it; a decision where no option fits those rules.
The owner session asks the escalated ones by cards (browser when more than four), and hands them back
to the worker only when the worker's report says they change other answered decisions.

**Full** answers every decision the same way, one-way doors included. The third kind still
escalates: an agent never answers against the human's written rules.

Every delegate mode ends with the sign-off, which lists the whole decision list.

## Chat budgets

| Piece | At most |
| --- | --- |
| Opening brief (every mode; right before the picker, or before the first decision dialog when the mode was named) | 5 lines |
| Round header (cards, compact chat block) | 3 lines per dialog or round |
| Chat before the first decision dialog | 12 lines |
| Compact chat block per question | 10 lines |
| Sign-off message | 80 lines for the decisions and amendments; the code key hunks come on top, at most 40 lines per file |
