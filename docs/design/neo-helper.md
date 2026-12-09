# A helper for Neo when work piles up

Status: proposal. Design only; no code in this PR. Builds on the clone in
[Neo attention](neo-attention.md); it changes that clone and adds no second system.

## In short

When more than 5 chores wait, or one has waited 5 minutes, the daemon starts one helper: a
fresh copy of Neo, on Neo's model. It checks progress, wakes stopped workers and finishes
todos whose check passes. Then it closes. Neo keeps talking with the human and keeps every
decision.

- A matter the helper works on is locked as a whole, so the two never act on it together.
- The helper leaves Neo one sentence per item. Today's clone finishes and tells Neo nothing.
- If the helper fails or the daemon restarts, unfinished items go back to Neo.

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

Everything else is refused, including `neo.question.ask`, which today's clone can use. When an
item needs a decision, the helper hands it back.

The helper keeps Neo's shell, because it reads pull requests there. The daemon cannot see what
a shell command does, so "no merges or releases from the shell" is a prompt rule only. Today's
clone has the same limit.

## One matter, one owner

Today the clone locks one reminder, so another message about the same todo still reaches Neo
and both can instruct its worker. The lock becomes the whole matter.

The daemon keeps one table in memory: matter → Neo or helper.

1. **The helper gets only free matters.** Neo has a matter from the moment a round names it, or
   Neo reads or changes it, until that turn ends. The helper never takes one of those.
2. **While the helper has a matter, its other chores wait.** They are not sent to Neo.
3. **Neo and the human always win.** When either changes the matter, or a P1 arrives for it, the
   matter is Neo's. The helper's next change to it is refused with "Neo has taken this back".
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

For each todo, the helper calls `neo.helper.report` with the todo, `handled` or `returned`, and
one sentence. In one transaction the daemon marks that todo's waiting items as dealt with and
stores the sentence as a progress line (P2) for Neo's next round:

> Helper: "Fix login retry": the review asked for two changes, so I sent the worker back to make them.
>
> Helper, back to you: "Pick a chart library": the worker wants a choice between two. Original: …

Lines collect, so Neo reads one short message rather than each report. A returned line carries
the original item, so nothing is lost. These lines are not chores and never go to a helper. When
every item of a matter is reported, the matter is free again.

If Neo took a matter back midway, the helper's sentence is still delivered, and the original
items also go to Neo.

## Failure and restart

| What happens | Result |
|---|---|
| The helper cannot start, errors, runs 30 minutes, or ends without reporting an item | the daemon closes it and writes the "back to you" line for each unreported item |
| The daemon stops normally | same |
| The daemon crashes | reported items are done; the rest were never marked, so they are still waiting. The lock table is empty |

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
- **Change the threshold** if the helper mostly returns items, or runs far more than 35 times a
  day.
- **Remove it** if busy replies did not get faster. That is a revert of step 5; the lock and the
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
   holder. `neo.question.ask` stays allowed until step 4.
   Estimate: 8 files, 150 lines, 220 test lines.
4. **Wire: `neo.helper.report`.** The operation, its transaction (extends
   `neo.attention.recordClone`) and the new prompts. The "A clone is handling this" line, the
   silent finish and the separate return message are deleted. The helper loses
   `neo.question.ask`, since it can now hand an item back.
   Estimate: 10 files, 190 lines, 240 test lines.
5. **Wire: the threshold.** Kinds say whether they are chores; `planNeoRound` hands over the
   backlog; storing a chore and the 5-minute mark can start a round.
   Estimate: 8 files, 120 lines, 200 test lines.

## Acceptance

| Case | Expected |
|---|---|
| 5 chores wait, the oldest for 4 minutes | no helper |
| a sixth arrives while Neo is in a long turn | the helper starts at once, without waiting for Neo |
| one chore has waited 5 minutes | the helper starts |
| 8 chores wait; 3 are on the matter Neo is working on | the helper gets the other 5 |
| the helper has a matter; a second report arrives for it | it waits, and neither Neo nor a second helper sees it yet |
| the helper has a matter; its worker reports a failure | Neo gets it at once; the helper's next change there is refused |
| Neo continues a worker while the helper has that matter | Neo's message goes; the helper sends nothing more there |
| the helper asks the human, adds a step or sends to a worker directly | refused by the daemon |
| the helper marks a todo with no check done | refused; it hands the item back |
| the helper reports 3 of 5 items, then the daemon crashes | Neo gets 3 sentences; the other 2 are waiting again; the old helper does not resume |
| the helper runs 30 minutes | it closes, and each unreported item reaches Neo once |

## Not in this design

More than one helper, a resident helper, a cheaper model, a settings switch for the threshold,
and any card for the human about the helper.
