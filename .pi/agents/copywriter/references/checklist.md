# Pre-proposal checklist

Run on every reader-visible text before it is proposed: hero, section title, step or card
text, FAQ answer, chip, button label, meta description, mail, DM. Written after the landing-page
rounds of 2026-11-08, where eight review rounds were needed because each section was rewritten
alone, kept a second section's job, and the text came before the criteria.

Order matters. A fail high on the list makes the lower checks pointless. Tick each box or name
the box that fails and why; "mostly" is a fail.

## 0. Before writing

- [ ] **Reader state in one sentence.** Where she comes from (ad, search, link, mail), what she
      wants, what she believes she cannot do. Every text starts from that sentence, not from the
      product. Default reader: `persona.md`.
- [ ] **One job per text, written down first.** Which single belief this unit installs
      (`structure.md` → Five Lightbulbs). On a page, list the job of every section once; a text
      that does a neighbour's job is cut, not kept.
- [ ] **Facts collected before drafting**: prices, dates, durations, counts, names of pages and
      deliverables, what the reader does herself. From the live page, the offer, or the operator.
      Nothing else may appear as a fact (`~/.pi/agent/agents/copywriter/references/method.md` → "The rule that outranks everything").
- [ ] **Decisions log read.** The page's own checklist (`docs/audits/<page>/text-checklist.md`)
      carries a dated decisions log. A line there wins over the brief and over your judgement.
- [ ] **At most three sections per run.** A rewrite of a whole page in one pass gets the hero
      right and the FAQ wrong. Split by page order; one proposal file per run.
- [ ] **Approval first.** Propose as a numbered list, or as a before/after file under
      `docs/audits/<page>/`; apply after the yes. Never apply a variant the operator did not see.

## 1. Budget (skim test)

- [ ] **Hero lede ≤ 60 words**, primary button inside the first screen at 1440×900 and 390×844.
- [ ] **Section intro: one sentence or none.** If the heading says it, the intro goes.
- [ ] **Step, card or offer text ≤ 35 words** plus labels. A named deliverable is a label
      („Leitfaden 3 · Design“), never described in the list.
- [ ] **FAQ answer ≤ 45 words**: objection, honest concession, the number.
- [ ] **Chip and button label ≤ 25 characters**, computed, never guessed.
- [ ] **Skim skeleton holds**: read headings, bold labels and first lines only. The story must
      be complete without the rest.
- [ ] **Said once on the page.** Each reassurance, number and guarantee has one place. Find the
      duplicate before adding a sentence.

## 2. Substance

- [ ] **No justification.** A price, a rule or a decision is stated, never explained („Zum
      Launch ist es günstiger, weil …“ goes). An explanation reads as doubt; the reason belongs
      in an FAQ answer only when she asks (operator decision 2026-11-08).
- [ ] **She can feel what she gets.** Every selling unit (hero, section heading, step, price
      card) names what changes in her day once she has this, in a concrete picture, not in a
      deliverable or an adjective: the website off her list, the Tuesday afternoon that is
      hers again, the client who reads one sentence and knows she is right here. Facts carry
      trust; the picture carries the decision. Cold is a fail (operator decision 2026-11-08).
- [ ] **Specific fact, not adjective.** Hours, euros, dates, page names. „etwa“ before every
      estimate (`copywriting-canon.md` → 1).
- [ ] **Her gain or her action first**, the method second. „Du bestellst …“, „Du beantwortest
      …“, never a task list of the writer's or the tool's work alone (rule 20).
- [ ] **Only what she does not know yet.** A fact she holds once she acts („the site belongs to
      you“) carries nothing; a fact that separates the offer („keine laufenden Kosten“) does.
- [ ] **No admission or disclaimer as an opener.** „Das Beispiel ist erfunden“, „keine Kundin“:
      an example is labelled („Ein Beispiel: …“), not confessed (operator decision 2026-11-08).
- [ ] **No framing of her time the operator has ruled out** (currently: no Abend framing for
      the buyer; the client's „abends“ inside example copy stays).
- [ ] **No assumed feelings or past** (`ai-slop.md` S18, S19) unless the operator keeps a
      line knowingly.
- [ ] **No promise, guarantee or result claim** (rule 7, HWG). Risk reversal and numbers carry
      trust. The emotional picture above describes her situation with the thing in hand, never
      a result of using it („mehr Anfragen“ is a promise, „die Website ist von deiner Liste“ is
      not).
- [ ] **Only what exists.** No feature that is not planned (an update promise when no update
      is planned), no bonus to fill a third bullet.
- [ ] **One name per thing** across the page: product, stage, reader's clients, action.
      Product vocabulary never changes between sections (Befund step 10).
- [ ] **Cross-document numbers**: years, hours, prices identical in hero, byline, About,
      prices, FAQ, meta description and ad copy (Befund step 9).

## 3. Form (Voice Gate)

- [ ] **`python3 -I ~/.pi/agent/agents/copywriter/scripts/check_text.py FILE` prints `CLEAN`**, headings included, run after
      the last edit (editing after the run means running again).
- [ ] **Advisory hits read, not waved through.** Allowed leftovers: a label line („Etwa
      4 Stunden.“), an inclusive „wir“ inside quoted example copy, a colon before a list or a
      label. Everything else is rewritten.
- [ ] **Slop the script cannot see, read by eye** (`ai-slop.md` S3, S7 to S12, S14, S17 to
      S22): contrast pairs, colon reveals, slogan endings, question runs, reflex triplets,
      forced symmetry, paired clauses („Du entscheidest, sie erklärt jeden Schritt“), filler
      („in deinem Tempo“, „einfach“, „schon bald“).
- [ ] **Typography and person**: du, „…“ quotes, no em dash, no exclamation mark, no Wir for
      his work, numbers in the page's spelling.
- [ ] **Full sentences with a verb.** Fragments only as labels or list items.

## 4. Fit on the page (with the impeccable skill)

- [ ] **Screenshot at 1440×900 and 390×844** of the changed section before proposing, and
      look at it: column heights, empty halves, a line wrapping to one word, a glyph list that
      breaks.
- [ ] **No new section for a short message.** Three lines belong inside the step or paragraph
      where they happen, not in a new component.
- [ ] **No layout code for a text problem.** Cut the text before touching CSS. A layout change
      needs the impeccable skill, `bun run check:fast`, and a measure-proportions run.
- [ ] **Existing components only**, in the project's styling system.

## 5. Hand-over

- [ ] Spec saved under `cms/.tmp/`, applied with `scripts/strapi-db-update.sh apply --spec …
      --confirm` on the local dev DB only; rollback file named in the report.
- [ ] Live check by curl for the new strings and the removed ones.
- [ ] Report in the `~/.pi/agent/agents/copywriter/references/method.md` → Output shape: open facts first, then per field before and
      after, then Befund with the gate output pasted, then open decisions as a numbered list.
