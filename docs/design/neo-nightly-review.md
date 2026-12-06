# Neo nightly review

Design, 2026-12-06. Builds on [Neo-owned agent memory](neo-agent-memory.md). No new subsystem.

## Goal

Once a night, Neo looks back over the day and tidies what it keeps: it removes duplicate
memories, shortens long ones, adds new lessons and fixes stale ones. The same pass checks the
standing rules. Standing rules load into every turn, so they must stay accurate. A thing the
human repeated on different days, and Neo never saved, becomes a rule so Neo stops asking about it.
A quiet day is skipped.

## What exists

- `memory.review.build` (`lib/neo/memory-review.ts`) is a pure superpipe pipeline. It decides
  when a review is due and writes the review turn.
- The `memory_review` schedule source (`lib/neo/memory-review-source.ts`) checks every 15
  minutes and sends that turn to Neo's own session. Today it fires after 20 unreviewed human
  messages, or during the 03:00 US Eastern hour if any are waiting.
- The turn holds human messages, every memory (up to 200) and the standing rules. Neo saves
  and deletes memories itself. It proposes rule changes through `neo.rule.ask`, which opens an
  Apply/Keep card.
- `neo.rule.save` refuses Neo callers ("This action needs the user", `admission.ts`). The card
  is the only way Neo can change a rule.

So most of the pass is already built. This design changes when it runs, what it reads, and
what it is asked to do.

## Where it lives

Daemon core, `lib/neo/`, in the existing two files. Memories and standing rules are Neo core
state, not domain knowledge, so the pass is not a pack. It stays one pipeline,
`memory.review.build`. Its gate and message builder are pure functions of facts handed in.
The schedule source does all reads and the send.

## Changes

1. **Nightly only.** `admitReview` admits a review only in the 03:00 Eastern hour, and only
   when the inputs since the last fired review number at least 5. Delete the 20-message
   trigger. One pass a day is enough, and mid-day passes compete with live work (the source
   has 58 `skipped_busy` runs so far). Inputs on a quiet day are kept and roll into the next
   night's count.
2. **Read the whole day.** Besides human messages, the source passes two more lists. Todos that
   finished since the last review (title and end state) show what was done. Cards the human
   answered (question and answer) show what Neo asked. "Since the last review" is the last
   `fired` run in `session_schedule_runs`, a fact the scheduler already records. The threshold
   counts all three lists.
3. **Three jobs in one turn.** The message asks Neo to:
   - Tidy memories: merge duplicates under one key, condense, fix or delete stale entries, and
     save new durable lessons. Memory changes apply directly, as they do today.
   - Review every standing rule against the day. If nothing needs changing, do nothing.
   - Promote patterns: when today's message or card answer matches an earlier one (found with
     `neo.ask.search` or an existing memory), turn it into a rule and delete the memory it
     replaces. Rules are capped at 20 and the live list is full, so a new rule must merge with
     an existing one or replace a stale one.
4. **One rule card a night.** All rule edits from the pass go into a single `neo.rule.ask`
   call: adds and removes together, at most one card per night, and none on nights with no
   rule change.

## Rules: direct edit or one card

The human asked for automatic. **Recommendation: one batched card a night**, not direct edits.

- Direct edits mean letting Neo call a rule write. That needs a new gate that admits it only
  during the review turn, because today's `neo.rule.save` refusal is the only thing that stops
  Neo from rewriting its own always-loaded instructions in any turn. That is new code and a new
  bypass.
- The card already exists and costs nothing to build. It costs one tap only on nights when a
  rule changes. Rules the human wrote in their own words are never reworded unseen.
- The live record shows the human applies almost every proposal (106 of 114). So the card is
  cheap, and if that tap still feels like friction, switching to direct edits later is a
  contained change: the review-turn gate plus a morning notice of what changed.

Memories need no card. They load only when a search hits them, so a wrong memory costs less.

## Slices

1. Pure: nightly-only `admitReview` with the 5-input threshold, and the new message sections
   (finished todos, answered cards, rule review, pattern promotion). Tests call
   `buildNeoMemoryReview` directly. A quiet day is `not_due`, a busy day at 03:00 is due, a
   busy day at 14:00 is `not_due`, and the message lists both new sections.
2. Wire: the source reads finished todos, answered cards and the last fired run, and passes
   them in. Verify on an isolated daemon by seeding a day of input and seeing the review turn
   arrive in Neo's session.

## Not included

No new table, no new operation and no worker memory access. No rule history beyond what
`neo_rule_proposals` already records.
