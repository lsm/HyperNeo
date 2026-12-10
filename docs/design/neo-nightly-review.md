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

1. **Nightly only.** `admitReview` is a pure decision over its inputs, `lastRunAt`,
   `lastTryOn` and now. It admits a review only in the 03:00 Eastern hour, only when
   `lastTryOn` is not already that Eastern date, and only when at least 5 inputs arrived after
   `lastRunAt`.
   `lastRunAt` is the cutoff of the last review Neo completed. The count runs from there, not
   from midnight: a skipped night carries its inputs forward, so 3 on one day and 3 the next
   make 6, and the review runs on the second night. Keep the 15-minute check so a busy skip
   can retry within the hour. Delete the 20-message trigger. One pass a night is enough, and
   mid-day passes compete with live work (the source has 58 `skipped_busy` runs so far).
2. **Read everything since the last completed review.** Besides human messages, the source
   passes two more lists. Todos that finished after `lastRunAt` (title and end state) show
   what was done. Cards the human answered (question and answer) show what Neo asked. The
   threshold counts the same records the turn shows: a message with no text left (image or
   reference only) is not shown and does not count, and five todos with no messages are
   enough.
3. **The cutoff moves only when the review completes.** The schedule note holds three
   fields. `lastRunAt` and the last human-message sequence mark the last completed review.
   `pending` holds the cutoff of the review just sent (the time the source read its inputs and
   the highest message sequence). `lastTryOn` is the Eastern date of the last try, kept apart
   from `pending`. The scheduler writes `pending` and `lastTryOn` when the turn fires. The turn
   ends by telling Neo to call `memory.review.done`, a new Neo-only operation with no input
   that copies `pending` into the completed cursors and clears `pending` only; `lastTryOn`
   stays, so a completed review also blocks a second one that night. If Neo fails, is interrupted or never calls it, the completed cursors stay put
   and nothing is lost: `lastTryOn` stops a second try that night, and the next night's review
   reads every input since `lastRunAt` again. The digest includes the cursors, so a night with
   only todos or answers can still fire.
4. **Three jobs in one turn.** The message asks Neo to:
   - Tidy memories: merge duplicates under one key, condense, fix or delete stale entries, and
     save new durable lessons. Memory changes apply directly, as they do today.
   - Review every standing rule against the day. If nothing needs changing, do nothing.
   - Promote patterns: when today's message or card answer matches one from an earlier day,
     propose it as a rule. Evidence must be a dated human message or card answer: earlier
     cards via `neo.ask.search`, earlier messages via `neo.conversation.asks.read`, or an
     existing memory that points to one.
     Keep the memory until the human applies that proposal; a later review removes the
     duplicate once the rule exists. Rules are capped at 20 and the live list is full, so a new
     rule must merge with an existing one or replace a stale one.
5. **One rule card a night.** The turn tells Neo to put all rule edits into a single
   `neo.rule.ask` call: adds and removes together, and no card on nights with no rule change.
   `neo.rule.ask` only dedupes by request id, so this is an instruction to Neo, not a check
   in code.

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
   (finished todos, answered cards, rule review, pattern promotion, the closing
   `memory.review.done` call). Tests call `buildNeoMemoryReview` directly. Four inputs are
   `not_due` and five are due at 03:00, also five todos with no messages. Three inputs on one
   night are `not_due`; three more the next night are due, and the turn shows all six. A busy
   day at 14:00 is `not_due`, a second check at 03:20 after a 03:05 try is `not_due`, also
   when that try completed and five new inputs arrived since. A try
   that never completed leaves `lastRunAt` unchanged, so the next night is due with the same
   inputs plus the new ones.
2. Wire: the source reads the note's cursors, finished todos and answered cards after
   `lastRunAt`, and passes them in; the scheduler writes `pending` on fire; add
   `memory.review.done`. Verify on an isolated daemon by seeding inputs, seeing the review
   turn arrive in Neo's session, and seeing the cutoff move only after Neo calls
   `memory.review.done`.

## Limits

- If the daemon is down or Neo is busy for the whole 03:00 hour, or the review does not
  complete, that night is missed and its inputs roll into the next night.
- Completion is Neo's own `memory.review.done` call. A review that crashes after partial memory
  edits is redone the next night. Memory saves overwrite by key, so the rerun does no harm.
- Above 200 memories the turn shows a count and asks Neo to search, so duplicate cleanup is
  best effort.

## Not included

No new table and no worker memory access. The only new operation is `memory.review.done`.
No rule history beyond what `neo_rule_proposals` already records.
