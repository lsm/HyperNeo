# Workers whose identity was never recorded

Status: proposal. Design only; no code in this PR. Split out of #11939.

## Problem

A todo send to a worker checks that the worker runs the requested provider,
model and effort (`requireSendIdentity`, `work-operations.ts`). For an
adapter whose identity cannot be changed (`identity.configurable === false`,
such as `claude-desktop`), `recordedIdentity` reads only the row written when
the session was started (`work_started_sessions`). A session started before
those columns existed has none of the three, so every send to it is refused
with "does not run provider …", which is wrong: nothing is known, so nothing
can mismatch. The adapter's status already reports the transcript's model
and effort.

## Change

`recordedIdentity` decides from the started record first, and uses the
observed status only when the record is wholly empty:

| Started record | Observed status | Result |
| --- | --- | --- |
| all three fields | any | compare it with the request, as today |
| some fields | any | compare the present fields; never fill a gap from the status; a missing field refuses with `incomplete recorded identity` |
| none | model and effort | use them, with the adapter's fixed provider (`anthropic` for `claude-desktop`), and compare |
| none | model or effort missing | refuse with `identity_required: no recorded identity for <adapter>:<session>; start a fresh worker` |

A field that differs keeps today's `does not run provider …` refusal. The
observed identity is not written back to `work_started_sessions`, and a
caller-supplied identity never stands in for it.

The decision is one pure function of the started record and the status,
returning an identity or the reason it is missing, and `recordedIdentity`
calls it. Its three callers in `work-operations.ts` use it the same way, so
a worker's identity means one thing everywhere:

- the send check (`requireSendIdentity`) returns the missing reason as its
  refusal;
- reusing an idle worker (`reuseIdleWorker`) and queueing behind a busy one
  treat a missing identity as "not a match" and move on to the next
  candidate, as they do for a mismatch today. So a pre-identity worker
  whose observed model and effort match is reused or queued behind like
  any other.

## Done when

- A pre-identity Claude Desktop session whose transcript shows the requested
  model and effort accepts a todo send.
- The same session is reused for a later matching todo, and a busy one is
  queued behind.
- A known mismatch, including one in a partial record, is still refused.
- A session with no record and no observed model or effort gets the
  `identity_required` reason, not a mismatch.
