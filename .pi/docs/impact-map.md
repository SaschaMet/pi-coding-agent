# Impact map: the file step 0 writes and opens

Step 0 (Clarify) ends with one file: the impact map of a change. This page defines that file.

## The rule in three lines

- One source: this file. The picture and the tables are two views of the same nodes.
- Read a path top-down: Why, then Who, then How (the question the actor asks), then What (our answer), then Where (the answer lands).
- Nothing is built that has no path to the Why. What has none is cut, with its reason.

## Marks

| Mark | Symbol | Meaning | Confirmed by |
| --- | --- | --- | --- |
| `stated` | ● | the request or the conversation says it | the human |
| `implied` | ◐ | a guess | the human, at the end of the walk |
| `check` | ◇ | where it lands; only the repository can confirm it | step 1 (Understand) |
| `open` | ○ | nobody knows yet | the walk asks it |

A `where` node takes `check`, or `open` when no place can be guessed.
A node the walk adds, or the human corrects, takes `stated` and the text the answer gives. A `where` node the human names takes `stated` too.

## The walk and the file

- The walk is every question step 0 asks, the agent's first one included. Each open node is asked once, top-down, one per question dialog, each with a guess; in chat when the harness has no dialog.
- An answer that settles nothing ("I don't know", a dismissed dialog) leaves the node `open` with its guess, and the walk moves on.
- The file is written when step 0 asked at least one question. A clear request that gets a task line needs no file; its `implied` nodes are the assumptions the summary names.
- The file opens once, at the end of the walk: the review tool's `annotate`, with its gate. Approve confirms the map; a comment refines it. A review closed without a decision confirms nothing: ask once in chat whether the map stands.
- Never edit the file while its review is open.
- No review tool (a worker, print mode): show the compact block in chat, at most 25 lines, one line per path with each node's symbol.

## Layout

Six sections, in this order:

1. **Picture.** One `mermaid` fence.
2. **Every path, with where it lands.** One table, with a row for each answer and each place.
3. **Answers you gave.** One row for each question.
4. **Cut, with the reason.** What left the change, why, and where it is tracked.
5. **Checks.** The three checks of the map itself: every What has a Where or is open, every Where sits under a What, and the shortest path reads as one sentence.
6. **Handoff.** Four lines: Confirmed, Unresolved, Assumptions, Next.

## The picture

- `flowchart LR`, with one node for the why, for each actor, for each question and for each answer. `where` nodes stay in the table.
- A label holds the symbol, the level and a short name, with `<br/>` between lines. Each answer is lettered A, B, C across the map; the picture and the table's Path column use that letter.
- One `classDef` per mark, named after the mark, with a fill colour at most: the symbol carries the meaning. The `class` lines come last.
- Past about 14 nodes, cut first. Still too big: the change should be split. Say so under Handoff.

## Where the file lives

`docs/specs/<name>/impact-map.md`. The session picks `<name>` at step 0, and the spec keeps that name. A change that ships no spec keeps its map there, alone.

## The ignore check

Before the first map in a repository, the session runs `git check-ignore -q docs/specs/<name>/impact-map.md`. Exit 0 means git ignores the file, so the map is written there. Any other result means the repository would track the file: nothing is written, and the human is asked once where the map may go. A session never edits `.gitignore` for a map.

## Privacy

A map can name a client. The review page stays local. Never paste a map into a pull request, a commit message or a tracked file.

## Example

The request was "Add a --dry-run flag to the sync script." The human ended the walk with "enough" after two answers, so one answer stays open.

#### Picture

```mermaid
flowchart LR
  WHY["● WHY<br/>Nobody loses a file they meant to keep"]
  OP["● WHO<br/>whoever runs the sync"]
  TM["● WHO<br/>teammates who use the synced copy"]
  H1["● HOW<br/>asks: Which files would be deleted?"]
  H2["◐ HOW<br/>is not surprised by a file that vanishes"]
  A["● WHAT A<br/>a list of the files the sync would delete"]
  B["○ WHAT B<br/>open"]
  WHY --> OP
  WHY --> TM
  OP --> H1
  TM --> H2
  H1 --> A
  H2 --> B
  classDef stated fill:#e6f4ea
  classDef implied fill:#fff4e0
  classDef check fill:#e8f0fb
  classDef open fill:#fdecec
  class WHY,OP,TM,H1,A stated
  class H2 implied
  class B open
```

Legend: ● stated, ◐ implied, ◇ check, ○ open. The colour repeats the symbol, so the symbol alone is enough.

#### Every path, with where it lands

| Path | Who | Asks (How) | Our answer (What) | Where it lands | Mark |
| --- | --- | --- | --- | --- | --- |
| A | whoever runs the sync | Which files would be deleted? | a list of the files the sync would delete | the sync script's flag parsing | ◇ check |
| B | teammates who use the synced copy | are not surprised by a file that vanishes | open | open | ○ open |

#### Answers you gave

| # | Question | Your answer |
| --- | --- | --- |
| 1 | What should the flag let you check before the sync runs? | Which files it would delete. I once deleted a config folder by mistake. |
| 2 | Who else is touched? | Teammates use the synced copy. Enough for now. |

#### Cut, with the reason

| What left this change | Why | Tracked in |
| --- | --- | --- |
| a confirmation prompt before every run | it slows the daily run, and the flag answers the same question | nowhere |

#### Checks

- Every Where sits under a What.
- Every What has a Where or is open.
- The shortest path reads as one sentence: "I help whoever runs the sync answer 'Which files would be deleted?' so that nobody loses a file they meant to keep, by a list the flag prints."

#### Handoff

| Line | Content |
| --- | --- |
| Confirmed | the why; both actors; the first question and answer A |
| Unresolved | answer B for the teammates |
| Assumptions | the teammates need to be told before a file vanishes; the list is enough to stop the mistake |
| Next | the spec, which lists the open answer under its Open Questions |
