# Follow a goal until the result holds

Proposal for Neo. Keep the [round loop](goal-work.md), the
[completion check](goal-final-standard.md) and the fixed Inbox, Scheduled
and Goals tabs. Change how people start work, see results and stay in
control. The recurring behavior below depends on [scheduled work](scheduled-work.md).

## Start where the request happens

“Train one round” starts a task. “Tell me every morning” previews a schedule.
“Keep training until word error rate is below 5%” previews a goal.
“Keep it below 5% after release” adds ongoing monitoring. A daily summary
can accompany any of these without dictating when work proceeds.

Show one editable preview in chat. Suggest it only when there is evidence of
an ongoing outcome. Dismissing a suggestion starts nothing. Reuse the preview
from **Follow as a goal** on an open matter and **+ New goal** in Goals.
The empty state asks “What should Neo keep working toward?” No form of
model, cadence or worker settings precedes that question.

> **Improve speech recognition** · Training project
>
> Finish when word error rate is below 5% on the frozen evaluation set.
> First, evaluate the existing checkpoint. After each run, evaluate again.
> Use the approved training pool for up to two runs and 24 GPU-hours total.
> Ask before increasing either limit, changing data or publishing a model.
> Report when ready or when you need to decide.
>
> **Start following**　Edit　Just one run

Use actual authorized resources and propose explicit limits. Ask one focused
question when the test, baseline, access or cost is unclear. “Just one run”
returns to ordinary task admission. Edit shows the first action, evidence
source, finish or maintain, reporting, resource limits and stop conditions.
For recurrence include the next two local times, zone and model cost.
Show what changed before accepting a revision. No preselected consent.

Prefer the current matter. Show its name, existing work and last useful
result. If ambiguous, let the person choose a matter or create one.
Recheck ownership and open status on acceptance. Open an existing linked
goal instead of adding another. Resume interrupted creation against the
same accepted preview and mandate revision. Two taps produce one goal.
Link back from the matter, chat receipt and Inbox to the same detail page.

## The first minute

Immediately show what Neo accepted, the first check and who owns it.
Use existing evidence before spending a turn. Show “No measurement yet”
with the missing source or next check. Never turn unknown into zero.
Reuse admitted work and its receipts before dispatch. If the first page
of a migration shipped, show “1 page verified · checking remaining scope”
until the inventory is known. A merged patch alone cannot prove the whole
migration. Keep the linked matter open while its goal is outstanding.
An individual step can close normally. Before closing the whole matter,
offer to keep following or explicitly end the goal with the remaining gap.

## What the person sees

Desktop and tablet keep the list beside the selected result when space
allows. Phones push detail and restore selection and scroll on return.
Keep the outcome and next action legible at large text sizes. Use existing
theme tokens, restrained separators, one prominent action and text labels
in both themes. Reserve the attention accent for a decision the user can make.

    Goals                                               + New goal
    Needs you · 1
      Speech recognition       5.6% → below 5%    Review compute limit
    Following
      Usage coverage           6 of 7 days met    Recheck tomorrow 09:00
      Activity migration       8 of 12 verified   Testing reconnect
    Maintaining
      Service latency          Within range       Checked 12 min ago
    Paused ▸                                      Ended ▸

Count goals once, even with several questions. Show the oldest actionable
one first and how many remain. Use one current question ID across surfaces.
If a card is missing, show recovery under Following and repair delivery.
Only request a human decision when there is a working action.

    Speech recognition                         Training project ›
    5.6% word error rate                       Down from 7.2%
    Target below 5% · same evaluation set       View evaluation ›

    The next run needs 8 GPU-hours. Only 4 remain.
    [Review limit]  [Keep limit and pause]

    Next    No run will start until this is resolved.
    Work    2,000-hour run finished · View result ›
    History and permissions ▸

Review opens the precise change, cost and authority before confirmation.
Show observations with time, source and comparable baseline. Link to the
underlying report and work. Give a plain-language gap for qualitative
tests. Keep round numbers, attempts and raw notes in history. A failed
refresh leaves the last success dated and marked stale. Disable stale writes
until refreshed. Isolate row failures and announce answer receipts in place.

Pause prevents new work and checks. Show which claimed jobs can continue,
with cancellation only where supported. Resume reconciles their results
before dispatch. End previews remaining work, stops future follow-up and
keeps history. Distinguish stopped from achieved. Retain unresolved outcomes.

## One decision about what happens next

Events and time are inputs to the same goal. People never have to select
a trigger type. Show the actual trigger and its fallback when one exists.

| Signal | What happens |
| --- | --- |
| Worker settles | Immediately reconsider the goal using its handoff, even overnight. |
| External change | An authorized subscription reports new evidence, such as GPU availability. Recheck it before claiming work. |
| Time due | The scheduler runs the agreed check or recovers a missed signal. An unchanged healthy sample costs no planner turn. |
| Person answers | Reconcile the current question, goal revision and open work. Show the resulting next action. |

For a 2,000-hour training dataset, evaluate the checkpoint as soon as the
run finishes. If still short, start the authorized 4,000-hour run immediately
when capacity and remaining budget permit. If results regress or evidence
is incomparable, diagnose before scaling. Never infer permission to double
spend. Set bounds on consecutive attempts, elapsed time and resource use.
Reserve against the remaining allowance atomically across parallel work.
If enforcement is unavailable, offer a bounded manual step only.

For **finish**, require the current reading, settled work and the existing
human confirmation. Show “Rechecking” after the press. A changed reading
or standard invalidates stale consent. On rejection record the gap and
require fresh evidence before asking again.

For **maintain**, confirm entry into monitoring and its recurring authority.
Stay active after confirmation. Sample at the agreed cadence or on changes.
Set an explicit breach and recovery rule in the preview to avoid repeated
alerts near a threshold. One breach opens one recovery effort. Reuse open
work until recovery is verified. Report recovery according to preference.
An unavailable source is unknown. Show its retry and escalate persistent
failure once. Healthy monitoring must not trip the planner's unchanged-wait
limit. No new round is needed just to record a healthy sample.

## Who gets a turn?

Choose the least expensive authorized route in the daemon before starting
a session. Apply this to every wake, including retries. A new observation
is a reason to reconsider the route, never an automatic model call.

| Decision | Route |
| --- | --- |
| Compare a known metric, wait, reconcile receipts or take an unambiguous approved next step | Core checks structured evidence and runs a registered operation through normal admission. No model or chat turn. |
| Interpret an ambiguous result or choose between approaches within one goal | Start one fresh, lightweight planner session for this decision. End it after recording its reading and action. |
| Carry out work requiring judgment | Use a separate worker with a bounded assignment. Reuse work already admitted for that step. |
| Resolve conflicting priorities across matters, allocate contested resources or make a consequential trade-off beyond the planner's remit | Wake Neo once with the specific decision, evidence and alternatives. Resume on the recorded decision. |
| Expand authority, spend beyond a limit or accept the final result | Ask the person on one linked card. Neither worker nor Neo can grant that consent. |

Give the planner the goal, current standard and limits, latest evidence,
open work and only relevant prior decisions. Carry continuity in durable
records. The worker gets its step, completion check and necessary references.
Keep routine progress in Goals. A worker reporting a result does not need
to start a turn in Neo's main conversation.

The direct path requires an approved structured rule with a known executor,
validated inputs, fresh evidence and available budget. Free text alone
cannot authorize it. Use the same step claim and completion checks as a
planner handoff. A missing measurement cannot count as success. If a check
fails, recover the measurement before considering another training run.

## Responsibilities and recovery

- Core owns admission, budgets, revisions and the single round decision in
  `placeOf`. Derive the visible state from the same facts. Distinguish
  queued, thinking, working, waiting with a reason, and unscheduled.
  Show a running step's own title. Terminal and paused states take priority.
- Scheduled owns durable deadlines, retries, period claims and restart
  recovery. Goal-owned checks are visible and editable inside Goals only.
  Keep an explicit user report in Scheduled. Ending one leaves the other
  intact. Replace the corresponding direct timer when wiring a shared
  deadline. Do not revive the closed legacy periodic goal schedules.
- Neo links the mandate, matter, steps and human cards. Recheck permissions
  and limits on every dispatch. A goal grants no extra merge, payment or
  publication authority. Packs supply domain observations and work receipts.
  Leave Space and private session ownership unchanged.
- Reconcile events, manual refresh and timer delivery against the current
  revision and evidence cursor. Claim one decision atomically. Reuse the
  same step identity across retries. A timeout prompts a lookup of the
  original work. Reconcile uncertain effects before retrying. On restart
  recover overdue checks and missing handoffs. A late result can update
  history without reopening ended work.
- Serve lightweight owner-scoped summaries using existing goal, round,
  step, question and schedule records. Fetch history on demand. Invalidate
  on activity and refresh on reconnect. Preserve old client reads.

## First delivery series

Start with truthful status. Measure against NeoGoals, its callers and tests,
goal.state.get, the round worker and placeOf. Each change below has one
purpose. Re-measure later series before splitting them.

1. Pin visible state for active work, questions, pauses and finished goals.
   Estimate: 2 files, 0 lines, 90 test lines
2. Extract the existing status decision from NeoGoals without changing it.
   Estimate: 2 files, 85 lines, 0 test lines
3. Build the shared summary from placement facts, latest reading and open work.
   Estimate: 3 files, 135 lines, 155 test lines
4. Return the summary in goal.state.get alongside existing fields.
   Estimate: 2 files, 45 lines, 70 test lines
5. Render the summary in list and detail, replacing local decisions on
   capable servers. Older servers get explicitly limited status.
   Estimate: 4 files, 150 lines, 125 test lines
6. Remove obsolete client inference and round-first metadata.
   Estimate: 2 files, 85 lines, 20 test lines

Next deliver the shared preview and matter handoff, then continuous execution
and recovery, then maintenance once scheduled claims and permissions ship.
Use the same contract for native clients. Keep monitoring unavailable until
limits and revocation are enforced.

## Release checks

Measure actual provider requests and Neo turns per goal through the daemon,
including retries and worker calls. Record the route and reason against
the decision and link existing usage receipts. Report calls, input/output
tokens and cost by role. Mark missing usage or pricing as unknown. Separate
training compute from orchestration costs. A missing trace cannot prove zero.

1. Run 100 healthy scheduled samples with a deterministic check. Show 100
   completed checks, zero model requests and zero Neo turns.
2. Finish the 2,000-hour run with a matching approved rule and a registered
   training executor. Verify one immediate 4,000-hour start, zero model
   requests and zero Neo turns. Repeat without budget and verify no start.
3. Deliver one completion three times, including across restart. Observe at
   most one planning decision and exactly one eligible downstream start.
4. Inject ambiguous evidence. Verify one isolated planner session with
   attributable calls, tokens and cost. Check its record survives session
   exit. Verify a separate worker session only if the action requires one.
5. Follow a routine goal through multiple handoffs with zero main Neo turns.
   Then introduce a cross-matter conflict. Verify one Neo decision request
   despite duplicate events, and no work outside the approved limits.

Prove chat, matter and plus reach one preview. Race two accepts. Show a
training handoff starts the next authorized run before the next scheduled
check. Race its receipt with a deadline and restart after dispatch. Expect
one run. Pause during training, revoke access and verify no further start.
Change the standard during confirmation and refuse the old answer.
Run healthy, missing, breached and recovered samples across a clock change.
Expect zero model calls for deterministic healthy checks, one recovery
effort and no duplicate Inbox or Scheduled rows.

Check phone and desktop with keyboard, large text, dark mode and reconnect.
Track time to first verified reading, stalled goals without a next action,
duplicate starts, unnecessary questions and cost per verified outcome.
Review individual failures before expanding the rollout.
