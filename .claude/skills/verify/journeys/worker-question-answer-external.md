# External worker card answers retry only definite refusals

Use SKILL.md's metadata-only in-process wrapper, with no model or fixed HTTP port:

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/worker-question-answer-external.ts
```

Pass `past` or `future` after the helper path (before the wrapper appends its
run directory) to select peer transcript timestamps one day behind or ahead of
the querying daemon. Run both modes sequentially with distinct evidence paths.

The helper owns a fresh daemon, HOME/data/DB and synthetic Codex SQLite state,
rollout and Desktop Unix socket. Its ps shim reports only the synthetic Desktop;
its open and gh shims refuse host app launches and GitHub access. No credentials,
real native state, GUI or provider turn is involved.

The production Codex adapter receives the human's answer through the real
neo.question.answer RPC. The queued worker input dispatches to a synthetic
Desktop peer and the dedicated driver refresh records its receipt. The card
must show accepted and the todo doing. Extract the full question ID from the
peer input's verification line and run `hyperneo question <id>` with synthetic
Codex, Claude Desktop and HyperNeo session identities. All three commands must
exit zero and read the recorded human answer. Keep `worker-lookups.json`.

Stop only that peer and make the process probe fail, then answer a new card.
The adapter refuses before dispatch with notSent. The delivery claim must be
released while the answer stays pending. Restore the peer and process the
driver refresh and worker input jobs. The real handler must retry and record
delivery.

For another card with an 80-character title, let the peer accept the input but
close its connection before acknowledging it. Withhold the input's rollout entry temporarily. The adapter's
not_delivered result must lack notSent. Restart only this daemon and run its
real refresh handler: the card must stay pending with no new peer input. Publish
that accepted input into the synthetic rollout, append 160 newer unrelated inputs,
then refresh again. The card must reconcile the exact worker-answer marker through
work.read, accept delivery and leave the todo doing,
without resending. An extra refresh must leave the peer input count at three.
Before the uncertain attempt, the helper also forces a definite refusal and
records 60 inputs while the answer waits. Feed the native rollout through the
production index ingester before each owned refresh. Reconciliation must use the
exact marker on the assigned worker via work.read, without a timestamp bound.
Both default and old bounded work.status views intentionally omit the accepted
marker; reconciliation.json records that the card still becomes accepted.
Restart must preserve the claim so no uncertain send is replayed. Missing retained
peer history remains uncertain; elapsed time never authorizes a resend or hold release.

Related coverage and known limits:

- [#8874](https://github.com/lsm/HyperNeo/issues/8874): these two clock modes now
  prove exact card recovery beyond 8/50 inputs. The owning-peer lookup journey
  separately covers remote routing, Desktop alias mapping and owned Copilot history.
- [#8888](https://github.com/lsm/HyperNeo/issues/8888): a slow external send can
  outlast the card client's reply timeout after the answer is stored. This
  journey does not prove prompt acknowledgement with a slow peer; that follow-up
  must preserve durable delivery without duplicating the worker input.

The complete marker must survive the adapter's actual 160-character recentInputs
projection. External answer markers go first. HyperNeo keeps its trailing
marker and recognizes queued payloads that predate the verification line.
Keep reconciliation.json with the
actual work.status projection, including a long card's shortened input text.
No marker or unavailable status is evidence of uncertainty, never permission to
resend. Other adapters without explicit pre-dispatch evidence remain conservative.

Keep immediate.json, observed.json, proof.log, run-status.json and cleanup.json.
The helper stops the daemon and every owned peer, removes synthetic native state,
HOME and daemon data, and exits after cleanup. The wrapper saves evidence outside
its disposable run and removes that run immediately. GUI rendering, real external
apps and agent triage remain unverified by this journey.

HyperNeo and adapters outside work.read's exact-input schema keep their question-answer work.status route;
never pass an unsupported adapter to the exact lookup. Status retains its
persisted dispatch-time anchor and accepts only an exact leading marker in the
assigned worker's projected user input. Unit fixtures use workInput's actual
whitespace normalization. A missing or clipped retained status remains uncertain:
it does not authorize a resend or release the hold. This fallback does not add
unbounded history lookup to Space or OpenCode.

The Space fallback regression calls the actual readHyperneoInputs reader with
60 older landed SDK inputs, the accepted answer and 160 later inputs. The answer
must reconcile once without resending; asking since epoch returns the oldest 50
inputs and fails. The status-only fallback keeps its existing timestamp/window
limits; clock-independent question-answer lookup remains the four named native adapters.
