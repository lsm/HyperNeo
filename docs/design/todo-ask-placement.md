# Where a Neo todo goes, and when it needs a card

Status: proposal, 2026-12-03. Design only. Changes `neo-todo-minimal.md` (how a todo joins an
ask) and the proposal rule in `neo-asks-the-human.md`. Paths without a prefix are under
`packages/daemon/src/lib/neo/`.

## Why

An ask does three jobs at once:

- **Approval.** The human's yes on its proposal card lets work run (`requireAcceptedAsk` in
  `proposal.ts`).
- **Grouping.** One ask is one card in the apps.
- **Tracking.** Its todos' states say whether the matter is done.

Because approval sits on the ask, the cheapest way for Neo to run its own next step is to
put it into an ask the human already approved:

- A new ask needs a human message (`input`) or a proposal card. Without either,
  `resolveNeoInputAsk` refuses `input_required` (`input-ask.ts`).
- With `askId` and no `input`, `resolveNeoInputAsk` returns that ask unchanged, and
  `requireNeoTodoAddAsk` (`todo-add-operation.ts`) only checks that it is open. Nothing checks
  that the todo belongs to that matter.
- The prompts push the same way: "Reuse an open ask for the same matter"
  (`neo.ask.propose`), and "for a plain follow-up to an open ask you own, also pass its askId"
  (`root.md`).

In real use, one ask gathered over 200 todos in four days. About a third named no earlier
step of that ask, and several were work on other parts of the project. Meanwhile proposal
cards are mostly a formality: about 92% of those opened in two weeks were answered yes.

The human wants both things: Neo should do the obvious next step without asking, and each
matter should be its own card. Today those pull against each other.

## Decision

Keep the three jobs and the names (ask, todo, question), but stop tying approval to the
ask. Two pure functions decide, from recorded facts only. No hierarchy: asks stay flat
under their project, and `parent_id` is not used.

### 1. Approval belongs to the todo

`planNeoTodoApproval(draft, facts)` returns `approved` with its basis, or `card`:

| The todo                                                                                        | Result                            |
| ----------------------------------------------------------------------------------------------- | --------------------------------- |
| Serves a human message (`input`)                                                                | approved: the human asked         |
| Neo's own, and `after` names an existing todo in the same project                               | approved: it follows that step    |
| Neo's own, with no `after`                                                                      | card: `neo.ask.propose`, as today |
| Any of the above that declares an outside effect, or a desktop app its ask's card does not list | card                              |

- A new required field `effects` on the draft lists outside effects: `money`, `account`,
  `publish` (sends or publishes outside). `[]` means none. Today the same rule is in the root
  prompt only; declaring it makes the gate check it, for human requests and Neo's own work alike.
- The result is written to the columns that already exist: `approved_at`, and
  `approval_question_id` when a card granted it. Today `approval_question_id` is never set.
- `requireAcceptedAsk` stays for asks that start from a proposal card, and for session
  requests.

### 2. The daemon picks the ask

`planNeoTodoAsk(draft, facts, now)` returns `join <askId>`, `open`, or `refuse`:

- **Human message:** unchanged, `planNeoInputAsk` decides.
- **Goal step:** unchanged, the goal sink adds to the goal's ask.
- **Neo's own todo:** decided by `after`, not by `askId`.
  - A prerequisite is **live** when it is not finished, or finished within the last 24 hours.
  - All live prerequisites in one open ask: join that ask.
  - No live prerequisite (empty `after`, or every step it names finished earlier): open a new
    ask in the same project, titled from the todo. Its topic comes from the ask of its first
    prerequisite.
  - Live prerequisites in more than one ask: refuse `after_spans_asks`.
- `askId` without `input` is refused for Neo: `ask_from_after: name the step this continues
in after; the daemon picks the ask.`

In two weeks of real use, todos with prerequisites almost always named a live one: 393
named an unfinished step, 79 a step finished within a day, and 3 only older steps. The
24-hour window changes little for real chains and stops Neo from attaching new work to a
step finished long ago only to land in a busy ask.

### 3. `after` may name a step in another ask

Today `after` must name todos in the same ask family (`neoTodoAfterRefusal` and
`planNeoTodoDependencies`, read through `listFamilyTodos`). A todo that opens a new ask keeps
its `after` ids, so the link to the step it came from is recorded once, in `depends_on`.

- The readiness check and the add check read the family todos plus the todos named in
  `depends_on`. A finished prerequisite in another ask counts as finished.
- The follow-up check (`todo-follow-up.ts`) counts a successor in another ask, so a research
  todo's follow-up still settles its ask.
- The card shows each prerequisite from another ask as one line: "follows: <title>".

### Why Neo gains nothing by stuffing

- Opening a new ask and joining an old one now cost the same: neither needs a card when the
  work follows a step.
- `after` makes a todo wait for that step, so naming an unfinished step only to join its ask
  delays the work.
- Naming an old finished step opens a new ask anyway.
- Worker reuse does not depend on the ask in the default mode: `chooseReusableWorker`
  (`../drivers/worker-reuse.ts`) reuses any free worker in the same folder and only prefers
  one from the same ask. The `per_ask` reuse preference keeps its meaning: one session per ask.

What a pure function cannot catch is a false `after` to a live step of the wrong matter.
The card's "follows" line makes that visible to the human.

## Prompts

- `root.md`: remove "for a plain follow-up to an open ask you own, also pass its askId" for
  Neo's own work; say that `after` places the todo, and that `effects` decides whether a card
  is needed.
- `neo.todo.add.md`: `askId` is only for binding a human follow-up message; describe
  `effects` and cross-ask `after`.
- `neo.ask.propose.md`: remove "Reuse an open ask for the same matter"; propose only work
  that follows no step, or that has an outside effect.

## Slices

Each slice is off fresh `dev`, near 300 production lines.

1. **Build:** `planNeoTodoApproval` and `planNeoTodoAsk`, with table tests.
2. **Wire:** cross-ask `after` in the add check, the readiness check and the follow-up check.
3. **Wire:** `neo.todo.add` places Neo's own todos with `planNeoTodoAsk` and refuses
   `askId` without `input`; the goal sink path is unchanged. Prompt text for placement.
4. **Wire:** `effects` on the draft and `planNeoTodoApproval` in the add gate, writing
   `approval_question_id`. Prompt text for `effects` and proposals.

## Acceptance

- Neo adds a todo whose `after` names an unfinished step of ask A: it joins A, with no card.
- Neo adds a todo whose only prerequisite finished two days ago: a new ask opens in the same
  project, with no card, and its card shows "follows: <that step>".
- Neo adds a todo with empty `after` and no `input`: refused, pointing to `neo.ask.propose`.
- Neo passes `askId` without `input`: refused `ask_from_after`.
- A todo whose live prerequisites are in two asks is refused `after_spans_asks`.
- A todo that declares `effects: ['publish']` needs a card, even when it follows a step.
- A research todo whose follow-up landed in a new ask lets its own ask settle.
- Goal steps still land in the goal's ask.
