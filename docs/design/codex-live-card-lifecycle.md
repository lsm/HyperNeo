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
inequality, never order, and ignore a live `wait` of 0, so a clock that did not
advance across a restart cannot hide a boundary.

`wait` advances only on a boundary the observer witnessed in the same turn:

1. a settled not-waiting reading followed by a settled waiting reading
   ("settled" as in the merged rules: by a resume with no reconciliation
   pending); or
2. within one attach generation, a request id not recorded before in this turn,
   recorded after a nonempty set of ids recorded in that same generation was all
   resolved.

On resume, Codex replays pending requests as ordinary requests with their
original ids, one at a time and interleaved with live traffic, and sends no
replay-end marker. The observer cannot tell a replay from a fresh request, so it
does not try. It keeps the request ids it recorded in the turn across socket
drops, like `wait`. A replayed prompt it saw before has a recorded id and keeps
the same card. Only a prompt first seen after the previous ones resolved is a
new wait. A daemon restart forgets the ids, so a replay seen after another
prompt resolved can advance `wait` once; the prompt is still pending, so the new
card is for a live wait.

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
`turnQuestionWake`, the attention event of a wake not yet handed off.

`neoTurnQuestionDue` for a question with `wait`:

- due when `id !== noted`; or when `wait !== 0`,
  `turnQuestionWait !== undefined` and `wait !== turnQuestionWait`;
- no anchor check. A settled wait is live now, so a turn that started before the
  todo's anchor still blocks the worker. (The strict `at > anchor` rule would
  reject it forever.)

A question with `wait` always writes `turnQuestionWait` when staged, 0 included;
only the live `wait` is ignored at 0. So a turn first noted at 0 after a restart
still re-notes at the next witnessed boundary.

Questions without `wait` keep today's rule. A record without `turnQuestionWait`
never re-notes. That covers records written before the upgrade. Copilot's
repeated journal starts, Claude transcript questions and completed Codex asks
carry no `wait`, so later timestamps on the same id still do not re-note.

### Stage, then wake

Merged `noteTurnQuestion` wakes Neo, then stages. For a question with `wait` the
order flips:

1. `stageTurnQuestion` writes the question, `turnQuestionWait = wait`, and
   `turnQuestionWake`: the full `turn.report` event (`since`, facts and text),
   built once here.
2. Neo is woken with that stored event.
3. `turnQuestionWake` is removed when the call returns `told` or a `superseded`
   drop, only if the stored event is unchanged. A `covered by card` drop, a
   `no_session` drop or a throw keeps it.

Once a relayed card opens, the todo becomes a card wait (`blockedBy: 'waiting'`)
and merged `noteTurnQuestion` adds `cardWaitProgress`, which bypasses the
covered drop. For a question with `wait`, the stored event omits
`cardWaitProgress` when the todo's open card is the recorded `turnQuestionCard`
for the same question id. That card already covers the turn, so the wake is held
until the card is answered.

Neo cannot read the wake before the stage exists. While `turnQuestionWake` is
present, every read whose question has the staged id, at any `wait` including 0
after a restart, runs steps 2 and 3 again with the stored event, never one
rebuilt from the live read. The id comes from the stored `since`, facts and
text, so a wake that reached the mailbox before a restart is deduplicated by its
submission key. A read that ends the wait drops `turnQuestionWake` with the
stage.

The runner's worker-status cache (`whenChanged`) skips a worker whose synced row
it has already seen. A todo whose incident holds `turnQuestionWake` bypasses
that cache, so a retry after a `no_session` drop runs on the next refresh even
when the worker row is unchanged.

The follow-through ladder must not erase this state either. Merged
`advanceFollowThrough` starts a fresh incident when the worker's activity is
newer than the incident, and `claimNudge` writes it whole. When the prior
incident holds `turnQuestionWait`, the fresh incident carries `turnQuestion`,
`turnQuestionWait`, `turnQuestionWake`, `turnQuestionCard` and a staged
`workerQuestion` from it, since `claimNudge` already admits the write only for
the same assigned worker. A redispatch incident carries them too, because merged
code claims it before `work.stop` runs, and a failed or unconfirmed stop leaves
the same worker assigned with its prompt open. They are cleared only by the
wait-end write, by a new stage, or when the todo's assignment changes. A
confirmed stop reads `done`, `failed` or `stopped`, which ends the wait, so the
redispatch path then clears them through the wait-end write. A failed stop can
leave the todo blocked as `stalled`, which merged `noteTurnQuestion` does not
follow; the pending-wake retry runs for a `stalled` todo too, so it is not
stranded there.

The wake id comes from the event, which uses `at` as `since`. Two boundaries can
share `at`, so a `turn.report` event for a question with `wait` adds
`facts.wakeKey`, its id and `wait` joined by `:`, and `neoAttentionUuid`
includes `wakeKey` when present. Two boundaries always wake separately; other
events keep their ids.

## Card lifecycle

- **First note:** Neo relays, and the merged path opens an `answerInApp` card
  and records `turnQuestionCard`.
- **Commit check:** when the staged question has `wait`, the relay snapshots the
  staged worker question, its id and `turnQuestionWait` before it starts. The
  card-write transaction (`writeCardReply`) admits the card only if the todo's
  record still holds that snapshot, and records `turnQuestionCard` in the same
  transaction. A clear that lands during the relay's awaits therefore either
  refuses the card, or comes after it and finds the card recorded, which it then
  retires.
- **Live check:** when the staged question has `wait`, the relay reads the
  worker's `work.status` first. It goes on only on a settled `needs_you` read
  whose `turnQuestion.id` is the staged id. A `busy` or failed read refuses
  without clearing, so Neo can retry. Any other read ends the wait (see below):
  the relay clears the staged question and returns `no_worker_question`, so a
  late relay never opens a card for a wait that has ended. Every clear of a
  stage (the relay's and the runner's) is a compare-and-clear on the same
  snapshot, so it never removes a newer boundary. Both entry points reach this
  check: Neo's `relay` and the watcher's `relaySessionQuestion`, which stages a
  cached notice and then calls the same relay.
- **Reuse:** when the staged question has `wait`, the relay first looks for an
  open card on the todo whose `turnQuestionCard.questionId` is the staged turn
  id. If one exists, it returns that card and leaves its text alone. Title,
  document and options no longer have to match, so a reworded relay is not
  refused as `card_open`.
- **New boundary, card open:** the new boundary is staged, and its wake is held:
  the open card covers it, so each refresh drops it as covered and keeps
  `turnQuestionWake`. The human sees one card per turn. If Neo relays anyway,
  the relay returns the same card.
- **Acknowledged with a held wake:** answering the card ends the cover, so the
  next refresh sends the held event. Neo relays, finds no open card and opens a
  new one for the wait that is still live.
- **Acknowledged:** "I answered in the app" answers the card as today. The noted
  id and `wait` stay. The same wait opens nothing new. A new `wait` in the same
  turn is noted again. The relay then finds no open card and opens a new one.
- **Wait ends:** for a question with `wait`, a read whose status is neither
  `needs_you` nor `busy`, or whose question id differs, ends it. This covers a
  prompt answered in the app with the turn still running, and the turn ending.
  The runner, from `settle` or `follow`, then makes one write, a transaction
  that re-reads the current todo, incident and recorded card instead of trusting
  the todo it held before the status read. If the recorded card for the ended
  question is open, it retires it and restarts the ladder. If not, it clears a
  matching unrelayed stage, so a later relay is refused. A card committed while
  the status read was in flight is thus still retired. An answered card needs
  nothing. The next wait in the same turn has a new `wait` and is noted; the
  next turn's wait has a new id.
- **`busy` reads:** they record and retire nothing, as merged. `wait` lives in
  the observer, so nothing is lost.

## Session watcher

`NeoSessionSeen` gains `wait?: number`, stored in a new nullable
`neo_session_seen.question_wait` column. In `planNeoSessionNotice` and
`planNeoSessionRevisit`, a question counts as asked when its id changed, or when
it has `wait`, `wait !== 0`, `prior.wait !== undefined` (0 included) and
`wait !== prior.wait`. A `wait` change counts as an observer change under the
merged `lastActivityAt` rule, so the fingerprint changes and the watcher reads
the thread. `relaySessionQuestion` stages the notice's question with its `wait`,
so the reuse rule above applies to the tracked todo.

## Tests

- Followed todo: A noted and relayed, acknowledged, then B in the same turn with
  a new `wait`: noted again, and a new card opens.
- Both boundaries between two Neo reads: noted once with the latest `wait`.
- Card open, new boundary, relay with a different title: the same card is
  returned, not `card_open`.
- Turn started before the todo's anchor, first seen waiting: noted.
- Restart while waiting, same turn already noted: no note.
- Restart, then a turn first noted at `wait = 0` (`turnQuestionWait = 0`), then
  a witnessed boundary: noted again.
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
- The wake reaches the mailbox, then the daemon restarts before
  `turnQuestionWake` is removed; the next read shows the same id with
  `wait = 0`: the stored event is sent again, and the mailbox still holds one
  entry.
- Card open (the todo now a card wait), a new boundary: the stored event has no
  `cardWaitProgress`, the wake is dropped as covered and `turnQuestionWake`
  stays. The human acknowledges the card while the worker still waits: the next
  refresh wakes Neo with the held event and a new card opens.
- `no_session` drop: `turnQuestionWake` stays. Two refreshes over the same
  synced worker row, Neo unavailable on the first and available on the second:
  the second wakes Neo.
- An older incident, a synced row held at `running` while the direct status
  reads `needs_you`: the first refresh stages the wake, Neo is unavailable, and
  follow-through starts a fresh incident. The second refresh sends the original
  stored event to Neo, and a relay still finds the stage.
- A synced idle row, a direct `needs_you` read and a staged wake with Neo
  unavailable; follow-through claims redispatch and `work.stop` fails (and,
  separately, the confirming read still shows `needs_you`): the next refresh
  still finds the stage and sends the original stored event.
- The wait-end write runs from settlement (`settle`) as well as `follow`: a
  doing todo whose wait ends before its first report retires or clears the same
  way.
- Live check passes, then the runner reads `running` and clears the stage before
  the card write: no card opens. The reverse order: `follow` starts its status
  read, the card commits, then the read returns a settled `running`: the runner
  retires the card.
- Rule 2 across a reconnect: A recorded, the socket drops, and on the new
  socket a fresh B is recorded and resolved before Codex replays A: `wait` does
  not advance, and A keeps its card.
