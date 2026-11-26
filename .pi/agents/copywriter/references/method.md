# Optimize Text

Take a German text, run a **Befund** on it, treat what is safe to treat, and return the optimized text.

**Befund** is the leading word and it is Sascha's own: on his site every section runs Anamnese → Befund → Diagnose → Behandlung. Same order here. You do not rewrite a text you have not diagnosed, and you do not treat what you were not asked to treat.

## Goal

Same process every run: diagnose, propose what changes meaning, fix what does not, verify against a fixed checklist. The output is a text that sounds like Sascha, is built the way readers read, and contains nothing he did not already say.

## Definition of Done

- Every hard rule in the Voice Gate passes. No exceptions, no "but it reads better".
- Nothing was added that was not in the source text or supplied by the user.
- Substance-level changes were proposed and approved, never applied silently.
- The reader's next step is at least as clear as before.
- Output follows the Output section: text first, Befund second.

## The rule that outranks everything

**Never invent content.** No claim, number, result, testimonial, case study, client name, guarantee, price, or anecdote that was not in the input or given by the user.

Sascha has **zero client proof** as of 2026-09. A fabricated "ein Kunde erreichte 40 % mehr Anfragen" is not a stylistic slip, it is a false statement on a live commercial site in a regulated health market. Where the method wants material he has not supplied, **name the gap in place** — `[BELEG FEHLT: …]` — and say so in the Befund.

Uncertainty is never smoothed over. It gets a number, or a plain refusal. That is the voice anyway.

## Two classes of change

Sort every edit into one of these before you make it.

### Text-level — apply without asking

Changes **how** the text says what it says.

- Sentence mechanics, word order inside a sentence or paragraph, topic positions, handoffs between sentences
- Cutting filler, hedges, meta-discourse, aggregated words, clichés
- Compression: cutting doublets and implied words, Nominalstil to verbs, stock phrases to the exact word, negatives to positives of the same strength (`~/.pi/agent/agents/copywriter/references/compression.md`)
- Grammar, agreement, typography, punctuation, German quotes „…“
- Formatting what is already there: a run of lines into a list, bolding an existing label
- Enforcing every Voice Gate rule
- Making an existing term consistent with its use elsewhere in the same text

### Substance-level — propose, never apply

Changes **what** the text says, claims, or contains.

- Adding or removing any claim, number, example, proof, section, or heading
- Reordering, merging, or splitting sections
- Changing the Point, the belief it displaces, the stated cost, the offer, the price, or the CTA
- Anything asserting something about his business, market, clients, or results
- Switching du/Sie, or changing how he names his readers' clients
- Cutting a qualifier that carries uncertainty (meist, in der Regel, noch), or rewriting a refusal or warning as a positive

**When in doubt it is substance-level.** Asking costs one message. Guessing costs a page that misrepresents him to a regulated audience.

## Workflow

Each step ends on a condition you can check. Do not start the next step before it is met.

### 1. Anamnese — establish the brief

Settle four things. Ask only what you cannot read off the text.

| Question | Default if unanswered |
|---|---|
| Which text, and where does it live? | Infer from content; state the inference |
| Who reads it, at which awareness stage? | Katrin, Problem Aware → Solution Aware (`~/.pi/agent/agents/copywriter/references/persona.md`) |
| Mode: improve a draft, build from notes, or review only? | Improve |
| What is fixed and must not change? | Price, offer scope, legal wording |

Then fill block 0 of `~/.pi/agent/agents/copywriter/references/checklist.md`: reader state in one sentence, the single job of the text, the facts it may use. No draft before those three lines exist.

*Done when:* all four are answered or defaulted in writing, and block 0 of the checklist is filled.

### 2. Befund — diagnose

Work top-down. A fault high on this list makes everything under it irrelevant; there is no point fixing rhythm in a text with no problem statement.

1. **Value** — does it solve a problem this reader has, or does it describe a topic?
2. **Point** — one central claim, displacing something she currently believes?
3. **Voice Gate** — run the table below. Mechanical, no judgement needed.
4. **Structure** — does each unit open with an Index that states its point? Run the Skim Test: read only the first line of each section; does that skeleton tell the story?
5. **Threading** — does each section develop the terms its opening announced?
6. **Sentences** — characters in subjects, actions in verbs, old information first, complexity at the end.
7. **Compression** — does any word repeat meaning another word already carries? Filler, doublets, implied modifiers and categories, Nominalstil, stacked negatives. Count ideas, not words: many words carrying few ideas is the finding.
8. **Aggregation** — every abstract noun replaced by an observable situation?
8a. **Reader benefit** — does every paragraph, and every sentence that is not pure evidence, answer the reader's question "Was habe ich davon?" A sentence that only describes the writer's work, the method, or a task list fails. Rewrite it so the benefit for her comes first, or cut it.
8b. **Aber rule** — every *aber*, *allerdings*, *jedoch* and *doch* (as "but") turns from the negative to the positive, never the other way round, and the paragraph ends on a solution, a next step, or a real question that opens one. See `~/.pi/agent/agents/copywriter/references/structure.md` → "The Aber rule".
8c. **Specific fact** — is the hook (headline, first sentence, button context) a concrete fact from his material that she can picture and check, or a sentence the writer made up? If made up, list candidate facts from the source and propose one (`~/.pi/agent/agents/copywriter/references/copywriting-canon.md` → 1, 2, 6).
9. **Cross-document** — does this text contradict a sibling? Check the live page, the FAQ, the offer, the ad copy, the plan. **Every significant finding in the 2026-09 homepage pass came from comparing two artefacts, not from reading one carefully.** A ranking promise in an add-on while the FAQ says rankings cannot be promised; a package in the FAQ that the Angebot does not sell; "ehemaliger Heilpraktiker" in the ads and "selbst Heilpraktiker" on the site; €450/month in the plan and €450/day in the setup doc. None of these is visible from inside one file.
9a. **Touchpoint consistency** — one action, one label, everywhere: ad, page heading, every button, form submit, sticky bar, confirmation, mail. Two labels for one action is a finding even when each label is fine alone (`~/.pi/agent/agents/copywriter/references/copywriting-canon.md` → 7).
10. **Naming drift** — is one thing called several names? *Befund / Analyse / kostenlose Analyse* was one product with three names across the same site. Pick the ownable one and retire the rest.

Sort each finding text-level or substance-level as you go.

*Done when:* every finding is written down and classified. Read `~/.pi/agent/agents/copywriter/references/structure.md` for 1, 2, 4, 5, 6. Read `~/.pi/agent/agents/copywriter/references/voice.md` for 3. Read `~/.pi/agent/agents/copywriter/references/compression.md` for 7. Read `~/.pi/agent/agents/copywriter/references/copywriting-canon.md` for 8c and 9a.

### 3. Gate — propose, then wait

**This step is what keeps the method honest. Do not fold it into the final report — by then the damage is done.**

Present, in this order:

1. **What I fix without asking** — the text-level list, summarised by kind, not itemised line by line.
2. **What I recommend but will not touch** — each substance-level finding **numbered**, so he can answer "1 und 3, nicht 2". For each: what you found, what it costs the reader, what you would do.
3. **What I need from you** — at most three questions, each with your best-guess default.

Then stop.

**Exception, Befund author mode:** when the `befund` skill runs this method in Phase 4, the agent is the author: apply text-level fixes directly and list substance-level findings under "Decisions for Sascha" (or in the run report). Do not stop and wait.

**Exception:** if he said "mach einfach" or is not reachable, apply text-level only, leave every substance-level item as a labelled gap in place, and say at the top what you left alone. **Silence is never consent for a substance-level change.**

*Done when:* an answer arrived, or the exception was invoked and declared.

### 4. Behandlung — rewrite

Only what step 3 approved. Structure first, then paragraphs, then sentences. Never sentence-polish a text whose structure you are about to change.

*Done when:* every approved item is done and no unapproved item was touched.

### 5. Kontrolle — verify

**Run the mechanical check as a command, not by eye.** Rules 1, 2, 3, 5, 9 and the vocabulary lists are greppable; reading for them does not work. In the 2026-09 pass this step was done by eye on one block and shipped six em dashes in output produced by the same session that was enforcing rule 1 on the input.

```bash
python3 -I ~/.pi/agent/agents/copywriter/scripts/check_text.py FILE [FILE ...]   # or: --stdin; exit 0 CLEAN, 1 FAILING, 2 usage error
```

The script (`~/.pi/agent/agents/copywriter/scripts/check_text.py`, tested by `~/.pi/agent/agents/copywriter/scripts/test_check_text.py` with `python3 -m unittest test_check_text` in that scripts folder, maintained in pi-coding-agent `.pi/agents/copywriter/scripts/` and synced; `npm test` there runs it) is the single source of the pattern list: rules 1, 2, 3, 4, 5, 9, the vocabulary lists, and the slop patterns S1, S2, S4, S5, S6, S13, S15, S16. `✗` lines fail, `~` lines are advisory. Change a rule in `check_text.py` (in the `scripts/` folder next to `references/`) and in `test_check_text.py` first, then this table.

Then the Skim Test. Then confirm nothing entered the text that was not in the input.

**Never assert a character count you have not computed.** Google caps are headline 30, description 90, callout 25, sitelink text 25, sitelink description 35, path 15. A proposed 39-character headline was labelled "30 chars" in this project and would have been rejected at upload.

Headings are checked like body text (since 2026-11-08: the old script skipped `#` lines, and an H1 contrast formula passed unseen). A heading hit that is a recorded operator exception (`~/.pi/agent/agents/copywriter/references/voice.md` → "Operator exceptions") stays and is named in the Befund.

`~` lines are advisory and do not block CLEAN. Compression hits: fix each or confirm it is a keeper per `~/.pi/agent/agents/copywriter/references/compression.md` (quantified uncertainty, a refusal that must stay negative). `R4 wir: inclusive?` hits: apply the rule 4 test (his business, or the two people in the conversation?); the hard R4 line only fires on corporate-we patterns.

Then walk `~/.pi/agent/agents/copywriter/references/checklist.md` blocks 1 to 4 (budget, substance, form, fit on the page) and report each failing box by name. Block 1 catches what the script cannot: too many words for a skimmer and a message said twice on the page.

*Done when:* the command prints CLEAN, the Skim Test passes, every checklist box is ticked or named as failing with a reason, and nothing was invented. If one fails, return to step 4. Do not ship with a known failure and a footnote.

If the text goes onto the website (page, landing page, blog post), it still has to pass the `helpful-content` skill before publishing. This Voice Gate result counts as its `SK2` evidence.


## Voice Gate

Mechanical checks. Run on input during Befund, and again on your own output during Kontrolle. Authoritative sources: `~/.pi/agent/agents/copywriter/references/voice.md` and `~/.pi/agent/agents/copywriter/references/ai-slop.md`. The method files are the only source; the Obsidian vault is not read.

| # | Rule | Fix |
|---|---|---|
| 1 | No em dash (—) as punctuation | Comma, colon, semicolon, or split the sentence |
| 2 | No exclamation marks | Let the content carry it: "Jeder Monat ohne System kostet dich Anfragen." |
| 3 | German quotes only: „…“ (inner: ‚…‘) | Replace straight `"…"` and the wrong closer `”` |
| 4 | No corporate "Wir" for his own work | He is one person; "Wir" invents a team. "Wir schärfen dein Profil" → "Ich schärfe dein Profil". **Inclusive "wir" (du + ich) is allowed** in conversation contexts: "Was du brauchst, klären wir im Erstgespräch." |
| 5 | du-form throughout | No mixing inside one text |
| 6 | No fear imagery, no threat scenarios | Consequence and arithmetic instead |
| 7 | No success promises, no guarantees | Risk reversal: "Das erste Risiko trage ich." |
| 8 | No superlatives, no hype | Deliverable descriptions: "komplette Analyse" |
| 9 | No filler: eigentlich, quasi, irgendwie, relativ | Delete. Do not replace |
| 10 | No formulas: "Nicht X. Y.", "Die Wahrheit ist", "Und genau das ist das Problem" | Say the thing plainly (`~/.pi/agent/agents/copywriter/references/ai-slop.md` S1, S4) |
| 11 | No rhetorical questions as a device | A real question the reader is asking is fine |
| 12 | No meta-discourse: "wie du gleich siehst", "lass mich erklären" | Jump into the matter |
| 13 | No comparative advertising | Say plainly what he does and for whom. No ranking against others, and no contrast formula („Du brauchst keine X. Du brauchst Y.“ is slop S1) |
| 14 | No engagement bait, no "Was denkst du darüber?" | End on the next step or on nothing |
| 15 | Numbers, not adjectives | "vier bis acht Wochen", not "schnell" |
| 16 | Emoji only at an emotional beat, never decorative | 🙂 after a congratulation, nowhere else |
| 17 | No forced symmetry, no quotable polish | Natural sentence length; not every paragraph needs a closing line (S9 to S12) |
| 18 | Aber rule: negative first, then *aber/allerdings/jedoch/doch*, then the positive | „Auf deinen Angebotsseiten fehlt der Ort. Den kannst du aber mit einem Satz ergänzen.“ Never „Es funktioniert bereits, jedoch nicht in Neustadt.“ |
| 19 | No paragraph ends on a problem | End on the solution, the next step, or a real question that opens one: „Was müsste auf der Seite stehen, damit Klientinnen aus Neustadt dich finden?“ Exception: evidence paragraphs of a Befund finding may end on the observation; their solutions follow in the later sections (see the `befund` skill) |
| 20 | Every paragraph answers "Was habe ich davon?" | Lead with her gain or the cost she avoids; the task or method follows as the means |
| 21 | No AI-slop pattern (`~/.pi/agent/agents/copywriter/references/ai-slop.md`, S1 to S22) | Rewrite as a plain report of what was seen and what follows. No exemptions |

Rules 1–5 are typography and person: check them with a search, not by reading. Rules 18 and 19 are flagged by the script (`~ R18`), then judged by reading: the script cannot tell negative from positive. Rule 21: the script fails on stock openers, question-answer pairs and meta-discourse, and flags (`~`) contrast, colon reveals, short fragments, abstract nouns and hedges for reading. Patterns S3, S7 to S12, S14 and S17 to S22 are not detectable: read the text against `~/.pi/agent/agents/copywriter/references/ai-slop.md` before you call it CLEAN.

**Several of these rules are stated more absolutely than the evidence supports.** Rule 4 was written as "never Wir" and had to be narrowed to corporate-we once his own inclusive "wir" showed up as a false positive. Rules 10, 11 and 13 bent under pressure in the same pass and were waved through as "accepted exceptions" — which usually means the rule is wrong, not that the text is:

| Rule | Where it over-reaches | The narrow version |
|---|---|---|
| 10 no "Nicht X. Y." formulas | Flags a legal correction such as "verbietet bestimmte Aussagen, nicht die Werbung selbst" | Only a factual correction of a belief the reader holds is exempt (ai-slop.md, S1 exception). Contrast pairs as style ("Kein fachliches Defizit. Ein Sichtbarkeitsdefizit.") are slop, operator decision 2026-10-26. |
| 11 no rhetorical questions | Flags real questions the reader is asking, which the Ansatz section uses well | Ban the *device* — a run of questions used for rhythm. One genuine question is fine. |
| 13 no comparative advertising | Flags "Wer aus dem Marketing kommt, kennt deine Klienten nicht" | Ban ranking claims against named competitors. Difference is stated as a plain fact about him, never as a contrast formula. |
| 17 no forced symmetry | Was once used to keep "Dir muss niemand erklären… Mir muss niemand erklären…" | No exemption since 2026-10-26: the anaphora is slop S10. Say it once. |

When a rule fires on text that is clearly right, fix the rule and say so. Do not file it as an exception.

## Decision table — which lens leads

| The text is | Lead with | Read |
|---|---|---|
| A website section or landing page | Five Lightbulbs, then Index/Discussion | `~/.pi/agent/agents/copywriter/references/structure.md` |
| A hero or headline | Index/Discussion + the WHO/WHAT/WHY blocks; a specific fact as the hook; 2–3 variants labelled by type (self-interest, news, curiosity) as test candidates | `~/.pi/agent/agents/copywriter/references/structure.md`, `~/.pi/agent/agents/copywriter/references/copywriting-canon.md` |
| A button or CTA label | Names the action and what happens next, in her words; one label per action across all touchpoints; fits one line on a 390px phone (about 25 characters, computed) | `~/.pi/agent/agents/copywriter/references/copywriting-canon.md` → 7 |
| An FAQ answer | Objection → honest concession → the number | `~/.pi/agent/agents/copywriter/references/persona.md` |
| A Befund mail | The six Befund rules; observation before every claim | `.pi/skills/befund/references/protocol.md` |
| A Befund document (the PDF) | The `befund` skill (`.pi/skills/befund/`) and its `references/writing-style.md`; this method for voice only | `~/.pi/agent/agents/copywriter/references/voice.md` → Register |
| An offer or "what I would do" section | Benefit first, then the means; Blocks for a Leistung. In a Befund: what he takes over, what she keeps, no hard selling | `~/.pi/agent/agents/copywriter/references/structure.md` → Blocks for a Leistung |
| A cold DM | Voice profile paragraph openers; free value before ask | `~/.pi/agent/agents/copywriter/references/voice.md` |
| An ad | Awareness stage first, then hook | `~/.pi/agent/agents/copywriter/references/persona.md` |
| A blog post | Index/Discussion, problem-first introduction | `~/.pi/agent/agents/copywriter/references/structure.md` |

## Gotchas

- **Aggregation is the default failure.** "Mehr Anfragen gewinnen" is invisible. "Dienstagnachmittag, 15 Uhr, zwei Stunden frei" is not. Delete: verbessern, optimieren, maximieren, skalieren, Wachstum, Effizienz, professionell, ganzheitlich, individuell, maßgeschneidert, ganzheitlich. Replace with an observable situation.
- **A task list does not sell.** "Ich baue ein Formular" tells her what he does. "Wer dich gefunden hat, kann dir mit zwei Klicks schreiben" tells her what she gets. Every offer item leads with her gain; the task follows as the means. A paragraph whose only content is his work fails rule 20.
- **Short beats complete in an intro.** An opening paragraph over three sentences is not read. One sentence what she gets, one what it takes, one who does it.
- **Her vocabulary, not marketing vocabulary.** She says Klient:in, Anliegen, Erstgespräch, Praxis, Auslastung. She does not say Kunde, Lead, Funnel, Conversion, Traffic, Ranking, Zielgruppe, skalieren. Using the second set marks the text as written by someone outside her world — which is the exact objection the business exists to defeat.
- **The market is sophisticated.** Every competitor already promises „mehr Anfragen“. A bigger claim does not beat that; the mechanism does (`~/.pi/agent/agents/copywriter/references/copywriting-canon.md` → 4). State how it works, let the outcome follow as a consequence.
- **Value before the ask, on every page.** A landing page or post gives her something usable today before the first ask (the Spiegel-Leitfaden on the launch page). Not only in DMs.
- **She is S-type: pressure backfires.** No countdown, no "nur noch 2 Plätze", no urgency theatre. Safety converts her; pressure loses her. Urgency lives in arithmetic.
- **HWG is live legal risk, not tone.** Heilsversprechen, Erfolgsgarantien, and Werbung mit Angst are prohibited in his clients' market and in his own copy about it. A sentence that promises a result is a compliance finding, not a style note. Flag it as such.
- **Compression is not shortness.** The goal is less repeated meaning, not fewer words per sentence. A long sentence where every word carries an idea stays. Chopping it into stubs breaks the rhythm rule and rule 17. And never compress away his honest qualifiers ("meist", "in der Regel", "noch") or a refusal ("Rankings kann ich nicht versprechen"): those words are the trust engine, not padding.
- **Verbless verdicts are slop, not a signature** (operator decision 2026-10-26, S6). "Diagnose gestellt. Jetzt zur Behandlung." becomes a full sentence or goes. A pointer in a DM („Hier die Landingpage: saschametzger.com“) is a label, not a verdict, and stays.
- **Do not assume what she wants** (S18). If she wrote only what she offers, say that; derive the scope from her own pages and name the page.
- **No admission lines about missing references.** Operator decision 2026-10-16: do not add or propose them. Honesty lives in refusals ("Garantien gibt es nicht") and in numbers, not in self-deprecation.
- **A named gap beats a confident sentence.** Fluent prose over invented substance is the exact failure that makes readers stop trusting a writer.
- **His own documents are the best critic.** The highest-value findings in the 2026-09 pass were all cases where the site broke a rule he had already written down: the Befund Template's "maximal drei Befunde pro Stelle" (his section had four), its check 11 "steht irgendwo, für wen die Praxis da ist, und für wen nicht" (his site did not say), and its Anamnese→Befund sequence (his section ran Anamnese→Symptome). **Before proposing anything, check whether he has already ruled on it.**
- **Establish the constraint before optimising for it.** A hero was optimised for Google Ads message-match before checking where the ads actually land — they landed on a different page, so the constraint did not apply and it overrode his positioning for nothing. One question would have prevented a full round.
- **State substance decisions before writing the text.** He answers a numbered list in seconds ("1 und 3, nicht 2"). Writing copy first and asking afterwards costs a round every time.
- **No justification lines.** Operator decision 2026-11-08: a price, a launch offer, a rule or a sequence is stated, never explained („Zum Launch ist es günstiger, weil die Leitfäden neu sind“ was cut). An explanation reads as doubt and costs the skimmer a sentence. The reason lives in an FAQ answer when she asks, nowhere else.
- **Copy is not cold.** Operator decision 2026-11-08: facts and numbers carry trust, but every selling unit also has to let her feel what she gets once she has it, in a concrete picture from her day, in her words: the website off her list, the afternoon that is hers again, the client who reads one sentence and knows she is right here. Describe her situation with the thing in hand, never a result of using it (that would be rule 7). A heading like „Sechs Leitfäden, drei Stufen“ is correct and dead; „Drei Stufen, dann ist die Website von deiner Liste“ is the same fact with her in it.
- **One job per text, one place per message.** The 2026-11-08 landing-page pass took eight rounds because each section was rewritten alone and kept a neighbour's job (the hero carried the technology reassurance, the technology section repeated the hero, the steps carried the technology again). Write the job of every section down first, cut whatever repeats, and fix a text that is too long in the text, never with layout code (`~/.pi/agent/agents/copywriter/references/checklist.md`).

## References

Read on demand. Do not preload.

| File | Read it when |
|---|---|
| [~/.pi/agent/agents/copywriter/references/checklist.md](checklist.md) | Every run: block 0 in Anamnese before drafting, blocks 1 to 5 in Kontrolle before proposing. Word budgets, one job per text, said-once rule, page fit, hand-over. |
| [~/.pi/agent/agents/copywriter/references/voice.md](voice.md) | Every run, at the Voice Gate. The full profile, banned and preferred vocabulary. |
| [~/.pi/agent/agents/copywriter/references/ai-slop.md](ai-slop.md) | Every run, at the Voice Gate (rule 21). The AI-slop catalogue S1 to S22 with examples. |
| [~/.pi/agent/agents/copywriter/references/persona.md](persona.md) | The text targets a customer: pains, beliefs, objections, awareness stages. |
| [~/.pi/agent/agents/copywriter/references/compression.md](compression.md) | Befund step 7, or any text that reads like speech: filler, doublets, implied words, exact word, positive form. |
| [~/.pi/agent/agents/copywriter/references/structure.md](structure.md) | Anything longer than a paragraph: Index/Discussion, intro slots, Five Lightbulbs, Skim Test. |
| [~/.pi/agent/agents/copywriter/references/copywriting-canon.md](copywriting-canon.md) | Hooks, headlines, offers, button labels, any page that sells: specific fact, untold process, plain limits, market sophistication, headline variants, inherent drama, touchpoint consistency, value before the ask. |
| [~/.pi/agent/agents/copywriter/references/sources.md](sources.md) | You need a project file this method draws on: status report, persona, live-audit, competitor copy, live ad copy. |

Everything this method needs is in its own files and the repo files listed in `~/.pi/agent/agents/copywriter/references/sources.md`. Do not search or read the Obsidian vault.

## Output

Two blocks, in this order. The text first, because that is what was asked for.

```markdown
## Text

<the optimized text, complete, ready to paste — no placeholders, no "…" >

## Befund

**Behandelt (text-level):** <what you fixed, by kind, 3-6 bullets>

**Nicht behandelt (substance-level):** <numbered, what you left and why it needs his call>

**Offene Belege:** <every [BELEG FEHLT] marker, or "keine">

**Voice Gate:** <"21/21" or the failing rule and why it stands>
```

In **review mode**, return the Befund only, and lead with what the text is trying to do and what already works before what is missing. That order is not politeness: if you have not shown you understood the intent, there is no reason to accept the criticism.
