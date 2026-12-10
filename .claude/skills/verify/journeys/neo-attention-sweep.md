# The sweep lists every todo only Neo can move (Wire)

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port. It pauses the job processor
while inspecting queued messages, then starts it for deferred admission. It
uses no model, provider, browser or external HTTP.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-sweep.ts
```

The helper seeds one open ask on a synthetic Neo session and runs the real
pack sweep (`NeoService.sweepPacks`) twice at each time, with a controlled
clock. A sweep with no round already running reads step facts once for both
the pack scan and the round.
Observe `neo-attention-sweep.json` and the mailbox queue it reads:

- a failed todo with an idle worker and no card is one line, "it failed", on
  one "Neo attention round" message, with no per-step wake; the
  unchanged list returns an hour later;
- a failed todo under an open card and a finished plan step are not on the
  list;
- once the failed todo is done it leaves the list;
- a finished todo marked `producesFollowUp` with nothing after it appears on
  the same turn list with instructions to add its follow-up;
- a worker recorded as running is now stopped, so a refresh followed by two
  sweeps puts each environment- and check-blocked todo on the same round. A held
  todo with the same worker stays off the round.
- a plan with no worker target names its missing implementation steps, then
  its missing check after a step is added, then its missing sign-off after the
  check passes. Its open sign-off card takes it off Neo's list. A design-only
  plan with no steps has no implementation-step gap.

A fresh step waits on a busy session. A worker idle signal does not wake Neo.
The main session's idle signal queues one deferred P3 round even if that session
has resumed processing. Repeating the signal adds no second wake. The helper
observes one deferred message with its P3 text through the authenticated session
messages RPC.

With many due steps and a held progress note, the round fits within 4 KiB
and reports the overflow. The sweep emits each visible step as a separate P3
line. Only steps handed to a clone are stored as rows, and those rows close when
the clone ends. Only visible steps count as told.
The next sweep can send omitted steps.
When a fresh scan finds an earlier start for a step, its next report starts at
zero prior tells and the report after the repeat interval shows one prior tell.
An empty sweep prunes inactive step history after 48 hours and retains live
held steps and records for other kinds.

A stalled todo appears once in P3 on the first sweep. Its second reminder, at
four hours, goes to a fresh clone of Neo without waking Neo: a `neo:clone:`
child session of Neo gets one brief with the item and one prior tell. The
clone's config drops the chat publish and card tools. The proof helper reports
each item the clone was given with `neo.helper.report`, then ends the clone with
a synthetic processing-then-idle signal, which unlocks its items and archives
the clone. The same handoff happens
for the failed step's and the corrected step's second reminders. The stall then
stays quiet for the rest of the episode. Refreshing
the worker does not enqueue a standalone reminder. An open card covering a
stall keeps it out of the round. Progress clears the stall and a later stall
starts with zero prior tells. After two tells and a day with no progress, the
matter's open card is posted into the human's chat once, naming the stall with
the text codes clients translate, and no second card opens. The helper reads that post through the authenticated
`neo.publication.read` RPC the chat uses. Once the human has answered every open
card and the stall remains, one human card names the stall and offers one button.

The upgrade fixture seeds a level-less worker note with its original receipt.
Human intake preserves the exact human text, and an already-enqueued wake
arrives on its own. Ordinary mailbox progress joins the held queue. At
sixteen minutes the busy session has neither drained the held rows through
driver refresh nor sent them from a sweep. On turn-settled, one deferred P2
round contains both notes. The original receipt and held row point to that
round, and retrying the original ID yields no duplicate.

After rebinding, a sweep delivers an older level-less note to its original
session once that session's own busy grace passes. The former session's
authenticated transcript shows the note without classified rows or scanned
state from the current Neo session.
If discovery of former sessions fails, the sweep still delivers progress to
the current session.
An overlapping P1 trigger and turn settlement still let the sweep deliver to
the former session. If that session's note changes during commit, a queued
settlement can run alongside the retry and only the replacement text is sent.

An oversized level-less log reaches the mailbox and SDK transcript as a
bounded preview with a handoff reference. The authenticated `handoff.read`
operation returns the whole original log, and retrying the note ID keeps the
same receipt.
The delivery teardown also removes a pending legacy note. A subsequent sweep
cannot deliver the cancelled content.

This does not show the round or the clone brief being consumed by a model turn, the 30-minute clone stop, the pack `waiting`
answer on a real pull request, or status from an external driver.

A matter named in a round stays with Neo until Neo's turn ends, so the script
ends that turn before it expects a second reminder to go to a clone. A matter
also stays with Neo when the same round tells Neo anything else about it, so the
earlier episode has its own matter.
