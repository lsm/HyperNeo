# A helper for Neo when work piles up

Status: proposal. Design only; no code in this PR. Builds on the clone in
[Neo attention](neo-attention.md); it changes that clone and adds no second system.

## In short

When more than 5 chores wait, or one has waited 5 minutes, the daemon starts one helper: a
fresh copy of Neo, on Neo's model. It checks progress, wakes stopped workers and finishes
todos whose check passes. Then it closes. Neo keeps talking with the human and keeps every
decision.

- A matter the helper works on is locked as a whole, so the two never act on it together.
- The helper leaves Neo one sentence per item, written as each one ends. Today's clone finishes
  and tells Neo nothing.
- If the helper runs out of time, fails or lets items go, only the unfinished ones go back in
  the queue. The next round sends them out again, to Neo or a fresh helper.

## Why

Two busy days were measured.

| Neo when a human message arrived | First reply (median / slowest 10%) | Real answer (median / slowest 10%) |
|---|---|---|
| idle | 0.2 / 0.9 min | 0.6 / 4.6 min |
| busy | 0.7 / 2.7 min | 1.2 / 6.4 min |

A "real answer" is the first reply that is not just "I'm on it". On the second day about 70 of
the 260 minutes Neo spent on attention rounds were pure chores: no reply, card, new step or
settled matter. That is the part a helper can clearly take.

It fixes only part of the delay. About 60% of Neo's turn time had a tool call running, and
faster tool calls are separate work.

## When it comes out

The daemon checks each time it stores a chore for Neo, when Neo's turn ends, on the 5-minute
sweep, and when the oldest waiting chore turns 5 minutes old. It starts the helper when:

- more than 5 chores wait, or the oldest has waited 5 minutes; or
- Neo was already told about a stuck todo once and it has not moved (today's rule, kept).

Otherwise items go to Neo as they do now. Only one helper runs at a time. While one runs, new
chores on other matters go to Neo as usual.

Why these choices:

- **On demand, not resident.** Starting one is cheap, and a fresh copy carries no old context.
  A resident helper would fill up with old context and need constant syncing with Neo.
- **Backlog and waiting time, not messages per hour.** Many messages do not mean Neo is behind.
- **5 and 5, not 10 and 10.** Replaying the two days, 10 and 10 starts it 1 and 4 times, which
  is too rare to help. 5 and 5 starts it 30 and 35 times. 3 and 3 starts it 90 times a day or more.

## What it takes

| The helper | Always Neo |
|---|---|
| a worker's done or progress report | human messages and card answers |
| a todo that stalled or is still stuck (P3) | everything marked "decide now" (P1), such as a worker's question or failure |
| a wait that ended, a released worker | cards and questions to the human |
| an idle worker whose pull request needs work | new steps, removed steps, changed plans, settling a matter |
| | money, merges, releases, settings, anything with no todo |

The left column is a set of attention kinds. Each kind says whether it is a chore, so a pack
declares its own.

The limits are enforced by the daemon, not by the prompt. The helper may call any read
operation and four others:

- `neo.todo.continue`: wake or instruct a todo's worker;
- `neo.todo.wait`: wait on a real condition;
- `neo.todo.done`: only on a todo that has a check, which must pass as it must today;
- `neo.helper.report`: say how an item ended (new, below).

Everything else is refused. Today's clone can also ask the human, remove a todo and write notes
in the matter; the helper loses all three on purpose. Dropping a step changes the plan, so an
obsolete todo goes to Neo with the reason, and the sentence in `neo.helper.report` replaces notes.
When an item needs a decision, the helper hands it to Neo.

**The helper has no shell.** Its session is started with file reading, file search and these
operations, and nothing else: no shell, no skills, no web. So it cannot merge, release or message
anyone outside the list, and no command is filtered. It does not need a shell. Todos, worker state
and worker history come from read operations (`neo.todo.read`, `work.status`, `work.read`), and a
pull request item already names the pull request and its state. In the recent clone runs the shell
served only to read a worker's history and one pull request. When an item needs more than that,
it goes to Neo.

## One matter, one owner

Today the clone locks one reminder, so another message about the same todo still reaches Neo
and both can instruct its worker. The lock becomes the whole matter.

The daemon keeps one table in memory: matter → Neo or helper.

1. **The helper gets only free matters.** Neo has a matter from the moment a round names it, or
   Neo reads or changes it, until that turn ends. The helper never takes one of those.
2. **While the helper has a matter, nothing about it goes out.** Neither Neo nor another helper
   gets its items, old or new. They wait until the helper is done with it or lets it go.
3. **Neo and the human can end the hold.** It ends when either changes the matter, or when
   something urgent (P1) arrives for it, such as a worker's question. Only then does Neo get the
   matter's items. The helper's next change there is refused with "Neo has taken this back".
4. **Changes to one matter run one at a time.** If the helper's change is already running, Neo's
   waits for it to finish, then is checked against the new state as usual.

The helper can change only matters it holds. Neo's reads of a held matter say "the helper has had
this since <time>", so Neo can answer if the human asks.

The check is one step in `invokeOperation`, where every call by Neo, the helper or the human
enters. It covers worker messages too: the helper can reach a worker only through
`neo.todo.continue`, and Neo's `work.send` names the todo, except when replying to a session that
wrote first. `message.send` to a session in Neo's own project names none, so there the daemon
looks up the todo that session is working on.

## How Neo learns what it did

As each item ends, the helper calls `neo.helper.report` with the todo, how it ended and one
sentence. The daemon stores the sentence and closes the item in one transaction, so a helper
that dies halfway still leaves its finished work known, and finished items are never sent again.

| How it ended | What Neo gets |
|---|---|
| `handled` | the sentence, with its next round, without being woken for it (P4) |
| `needs_neo`, because it takes a decision | the sentence and the original item, as progress (P2) |

For example:

> Helper: "Fix login retry": the review asked for two changes, so I sent the worker back to make them.
>
> Helper, for you to decide: "Pick a chart library": the worker wants a choice between two. Original: …

If the human asks before that round, Neo still knows: reading a todo or matter shows who holds it
and any helper sentence Neo has not received yet. These lines are not chores and never go to a
helper. When every item of a matter has ended, the matter is free again.

If Neo took a matter back midway, the helper's sentence is still delivered.

## Unfinished items, failure and restart

A helper gets 15 minutes instead of today's 30. Measured runs took about a minute, and items
wait while it runs. When it ends for any reason, every item it has not reported goes back in the
queue with its original time, and a round runs at once. With 10 items and 3 reported, 7 go back.

That round treats those 7 like any others: a fresh helper takes them if Neo is behind,
otherwise Neo does. An item that came back unfinished twice goes to Neo, so it cannot circle
between helpers.

**Every item handed out is a stored row first.** Most items already are rows in Neo's queue
(`neo_notes`). Items the round finds by scanning, such as a stalled todo, are not: once the helper
wakes the worker, the next scan no longer finds them. So before the helper starts, the round
writes each scanned item as a row in that same queue and marks every row it hands out with "given
to a helper" and how many times. Both happen in the round's own transaction. While such a row
waits, the scan does not add the same item again. A marked row closes only when the helper
reports it or Neo receives it; an open card on the todo no longer drops it.

So an unreported item always comes back, even if its todo no longer looks stuck. It says "a helper
had this and stopped before reporting; read the todo and its worker first", and whoever gets it
sees there what was already sent.

| What happens | Result |
|---|---|
| the helper runs out of time, errors, cannot start or ends early | the daemon stops it, then puts its unreported items back in the queue |
| the daemon stops normally | same |
| the daemon crashes | unreported items were never closed, so they are still in the queue with their count; only the lock starts empty |

One gap is fixed first. From reading the code, after a crash the daemon may resume a clone's cut
turn while the same items also go back to Neo. This was not reproduced. The daemon will close
leftover helpers at startup, as it does for the nightly review, and turn recovery will skip
sessions that are closed.

One small risk remains: after a crash, a resumed Neo turn holds nothing until it next touches a
matter. A helper started in that gap could take the same one; Neo's next change takes it back.

## Model and cost

The same model and thinking level as Neo, because it judges whether work is really done. A
cheaper model that gets this wrong costs Neo more time than it saves.

Five measured clone runs took 0.3 to 1.1 minutes and cost $0.14 to $0.41 each at list price,
with few items each. A helper takes more items, so expect more per run. At 30 to 35 runs a day
the estimate is 10% to 25% on top of Neo's own cost, before the turns it saves Neo.

## Did it work?

After a week, run the same queries over the same tables (requests, replies, turns). No new
counters.

- **Keep it** if the busy row above got faster, in both the median and the slowest 10%, and no
  worker got an instruction from both for the same event.
- **Change the threshold** if the helper mostly passes items to Neo, or runs far more than 35 times a
  day.
- **Remove it** if busy replies did not get faster. That is a revert of step 8; the lock and the
  report still serve stuck todos.

Two days is a small sample, so compare days with similar message counts.

## Change plan

Each step is one PR from `dev` and works alone. Order matters.

1. **Fix: close leftover clones at startup.** `clone.ts` gains the `recover` the nightly child
   has; `restart-turn-recovery.ts` skips closed sessions.
   Estimate: 5 files, 45 lines, 90 test lines.
2. **Build: the lock.** `lib/neo/matter-holds.ts`: who has a matter, taking it, taking it back,
   and one change at a time. Pure rules plus one in-memory table.
   Estimate: 2 files, 100 lines, 160 test lines.
3. **Wire: the lock and the operation list.** One step in `invokeOperation`; today's clone holds
   matters instead of reminders; rounds leave held matters out; todo and matter reads name the
   holder. The clone's session loses its shell, skills and web. Cards, removal and notes stay
   allowed until step 6.
   Estimate: 10 files, 165 lines, 240 test lines.
4. **Wire: hand out stored rows.** The round's commit writes scanned items as rows and marks what
   it hands out; `planNeoRound` skips a scanned item that already has a row.
   Estimate: 5 files, 90 lines, 160 test lines.
5. **Build: `neo.helper.report`.** The operation and its transaction (extends
   `neo.attention.recordClone`), registered but not yet offered to the clone.
   Estimate: 5 files, 110 lines, 170 test lines.
6. **Wire: the report.** The clone gets the operation and its new prompt, and loses cards, removal
   and notes, since it can now pass an item to Neo. Unreported items go back in the queue, and the
   second return goes to Neo. Neo's prompt (`root-turn-end.md`) describes the helper instead of the
   "A clone is handling this" line. The old finish, return message and line stop being used.
   Estimate: 6 files, 80 lines, 120 test lines.
7. **Delete: what step 6 replaced.** The silent finish, the return message and its prompt
   (`attention-clone-return.md`), and the code for the "A clone is handling this" line.
   Estimate: 5 files, 60 lines, 40 test lines.
8. **Wire: the threshold.** Kinds say whether they are chores; `planNeoRound` hands over the
   backlog; storing a chore and the 5-minute mark can start a round.
   Estimate: 8 files, 120 lines, 200 test lines.

## Acceptance

| Case | Expected |
|---|---|
| 5 chores wait, the oldest for 4 minutes | no helper |
| a sixth arrives while Neo is in a long turn | the helper starts at once, without waiting for Neo |
| one chore has waited 5 minutes | the helper starts |
| 8 chores wait; 3 are on the matter Neo is working on | the helper gets the other 5 |
| the helper has a matter; a second report arrives for it | it waits; neither Neo nor another helper gets it until the helper is done |
| the helper has a matter; its worker reports a failure | the hold ends and Neo gets it at once; the helper's next change there is refused |
| Neo continues a worker while the helper has that matter | Neo's message goes; the helper sends nothing more there |
| the helper asks the human, adds a step or sends to a worker directly | refused by the daemon |
| the helper marks a todo with no check done | refused; it passes the item to Neo |
| the helper reports 3 of 10 items, then runs out of time | Neo gets 3 sentences; the other 7 go out once in the next round, to a fresh helper or Neo; the 3 are not sent again |
| the same, but the daemon crashes | same, and the old helper does not resume |
| the helper wakes a stalled todo's worker, then the daemon crashes before the report | the item comes back once and says a helper had it, though the todo no longer looks stalled |
| the helper tries to run a command | it has no tool for it |
| an item came back unfinished from two helpers | the next round sends it to Neo |
| the human asks about an item the helper just finished, before any round | Neo reads the todo and sees the helper's sentence |

## Not in this design

More than one helper, a resident helper, a cheaper model, a settings switch for the threshold,
and any card for the human about the helper.
