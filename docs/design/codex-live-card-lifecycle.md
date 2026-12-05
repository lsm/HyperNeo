# One card per waiting Codex turn

[Live requests](codex-live-requests.md) makes a Codex turn that waits on an
app-server prompt read `needs_you`, with no `turnQuestion`. Neo then uses the
generic `needs_you` path: one note per incident and no linked card. This design
gives that wait a card, using the merged relay path for native prompts
(`answerInApp`).

**Decision:** a settled Codex wait carries one generic `turnQuestion` per turn.
A new field, `wait`, marks the latest wait boundary the observer saw in that
turn. Neo and the session watcher note the question again when `wait` changes,
whatever state the card is in. A relayed card is found again by turn id, not by
its wording, and only while the worker still waits in that turn. Only questions
that carry `wait` use it, so other producers and stored records keep today's id
rule.

## The question

On a `needs_you` read, `status` adds:

```ts
turnQuestion: {
  id: `codex-wait:${turnId}`,
  at,        // daemon ms; see below
  wait,      // boundary stamp, or 0
  text: 'Codex is waiting for you in the app.',
  actions: [],
  answerInApp: true,
}
```

The text is generic on purpose. Prompt details change as prompts resolve, and a
card is written only when Neo relays it. Details stay in `waitingFor`, as in the
merged design. `WorkTurnQuestionSchema` gains `wait: z.number().optional()`,
described as the wait-boundary opt-in.

## Wait boundary

The observer keeps, per thread, the rollout turn id and its last `wait`. This is
retained identity, kept apart from freshness: a socket drop clears facts and
prompts but not `wait`. A daemon restart starts at 0. Readers compare `wait` for
inequality, never order, and ignore 0, so a clock that did not advance across a
restart cannot hide a boundary.

`wait` advances only on a boundary the observer witnessed in the same turn:

1. a settled not-waiting reading followed by a settled waiting reading
   ("settled" as in the merged rules: by a resume with no reconciliation
   pending); or
2. within one attach generation, a new request id recorded after a nonempty set
   of ids recorded in that same generation was all resolved. Ids replayed on
   attach set the current set; they never advance `wait`.

It becomes `max(now, wait + 1)`, so it grows strictly, even in the same
millisecond. A new turn id resets it to 0. Rule 2 catches prompt A ending and B
starting between two status reads, when the status edges collapse to no change.
Rule 1 covers prompts the observer cannot receive.

A first wait in a turn with no witnessed boundary, after a restart or during a
socket drop, keeps the current `wait`. This is the missed-interval rule: if Neo
already noted this turn, it does not note it again. An open card still covers
the wait. If the card was acknowledged, the todo still reads `needs_you` and
holds its worker, and the next witnessed boundary opens a new card.

`at` is the daemon time when the current boundary was first settled, never
Codex's seconds-based turn time.

Because `wait` is a value in the observer, a Neo read every 60 s sees the latest
value. A boundary between two reads is not lost.

## Neo's due gate

The incident record gains two fields next to `turnQuestion`, written only for a
question with `wait`: `turnQuestionWait`, the staged boundary, and
`turnQuestionWoken`, the boundary whose wake was queued.

`neoTurnQuestionDue` for a question with `wait`:

- due when `id !== noted`; or when `wait !== 0`, `turnQuestionWait` is set and
  `wait !== turnQuestionWait`; or when `turnQuestionWait` is set and
  `turnQuestionWoken !== turnQuestionWait` (staged, wake not yet queued);
- no anchor check. A settled wait is live now, so a turn that started before the
  todo's anchor still blocks the worker. (The strict `at > anchor` rule would
  reject it forever.)

Questions without `wait` keep today's rule. A record without `turnQuestionWait`
never re-notes. That covers records written before the upgrade. Copilot's
repeated journal starts, Claude transcript questions and completed Codex asks
carry no `wait`, so later timestamps on the same id still do not re-note.

### Stage, then wake

Merged `noteTurnQuestion` wakes Neo, then stages. For a question with `wait` the
order flips:

1. `stageTurnQuestion` writes the question and `turnQuestionWait = wait`. It
   keeps `turnQuestionWoken` for the same id and clears it for a new one.
2. Neo is woken.
3. Once the attention call returns, told or dropped, `turnQuestionWoken = wait`
   is written, only if the staged id and `turnQuestionWait` are unchanged.

Neo cannot read the wake before the stage exists. If step 2 throws, step 3
fails, or the daemon stops between them, the next read finds the boundary staged
but not woken and runs steps 2 and 3 again. The retry carries the same wake id,
so a wake that did reach the mailbox is deduplicated by its submission key.

The wake id comes from the event, which uses `at` as `since`. Two boundaries can
share `at`, so a `turn.report` event for a question with `wait` adds
`facts.wakeKey`, its id and `wait` joined by `:`, and `neoAttentionUuid`
includes `wakeKey` when present. Two boundaries always wake separately; other
events keep their ids.

## Card lifecycle

- **First note:** Neo relays, and the merged path opens an `answerInApp` card
  and records `turnQuestionCard`.
- **Live check:** when the staged question has `wait`, the relay reads the
  worker's `work.status` first. It goes on only on a settled `needs_you` read
  whose `turnQuestion.id` is the staged id. A `busy` or failed read refuses
  without clearing, so Neo can retry. Any other read ends the wait (see below):
  the relay clears the staged question and returns `no_worker_question`, so a
  late relay never opens a card for a wait that has ended. Both entry points
  reach this check: Neo's `relay` and the watcher's `relaySessionQuestion`,
  which stages a cached notice and then calls the same relay.
- **Reuse:** when the staged question has `wait`, the relay first looks for an
  open card on the todo whose `turnQuestionCard.questionId` is the staged turn
  id. If one exists, it returns that card and leaves its text alone. Title,
  document and options no longer have to match, so a reworded relay is not
  refused as `card_open`.
- **New boundary, card open:** Neo is noted again. Its relay returns the same
  card, so the human sees one card per turn.
- **Acknowledged:** "I answered in the app" answers the card as today. The noted
  id and `wait` stay. The same wait opens nothing new. A new `wait` in the same
  turn is noted again. The relay then finds no open card and opens a new one.
- **Wait ends:** for a question with `wait`, a read whose status is neither
  `needs_you` nor `busy`, or whose question id differs, ends it. This covers a
  prompt answered in the app with the turn still running, and the turn ending.
  The merged branch retires an open card and restarts the ladder. With no open
  card, the runner clears the staged question, so a later relay is refused. An
  answered card needs nothing. The next wait in the same turn has a new `wait`
  and is noted; the next turn's wait has a new id.
- **`busy` reads:** they record and retire nothing, as merged. `wait` lives in
  the observer, so nothing is lost.

## Session watcher

`NeoSessionSeen` gains `wait?: number`, stored in a new nullable
`neo_session_seen.question_wait` column. In `planNeoSessionNotice` and
`planNeoSessionRevisit`, a question counts as asked when its id changed, or when
it has `wait`, `wait !== 0`, `prior.wait` is set and `wait !== prior.wait`. A
`wait` change counts as an observer change under the merged `lastActivityAt`
rule, so the fingerprint changes and the watcher reads the thread.
`relaySessionQuestion` stages the notice's question with its `wait`, so the
reuse rule above applies to the tracked todo.

## Tests

- Followed todo: A noted and relayed, acknowledged, then B in the same turn with
  a new `wait`: noted again, and a new card opens.
- Both boundaries between two Neo reads: noted once with the latest `wait`.
- Card open, new boundary, relay with a different title: the same card is
  returned, not `card_open`.
- Turn started before the todo's anchor, first seen waiting: noted.
- Restart while waiting, same turn already noted: no note.
- Rule 2: A resolved, then B recorded in one attachment with no status change:
  `wait` advances.
- A Copilot question re-read with a later `at`, and a stored incident without
  `turnQuestionWait`: not noted again.
- Watcher: unassigned session, waits A and B with no clear seen by the watcher,
  new `wait`: a second notice.
- Two boundaries with the same `at` and different `wait`: two wakes with
  different ids.
- A noted, then the worker reads `running` (or `done`) before Neo relays: the
  relay returns `no_worker_question`, through Neo's relay and through the
  watcher's cached notice, and no card opens.
- A relayed and acknowledged, then B staged; Neo relays B on its wake: the card
  opens (the stage precedes the wake).
- Wake throws after the stage: the next read wakes again with the same id, and
  the mailbox holds one entry.
- Rule 2: ids replayed on attach, then resolved: `wait` does not advance.
