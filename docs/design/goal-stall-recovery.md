# Recover stalled goals without a human event

Status: proposal.

## Problem

Neo is event-driven, but three missing or misleading events can leave work idle:

- No todo is doing or runnable, while active goals still have next steps. Nothing wakes Neo to dispatch them.
- A goal session records repeated work runs with no effect, but only daily reviews escalate. Neo can miss the stall for hours.
- A Claude Desktop session whose `work_started_sessions` row predates identity recording cannot receive todo work, even when its transcript records model and effort. The refusal incorrectly reports an identity mismatch.

Add the two missing Neo wakeups and repair the legacy identity fallback. Do not change review latency, deployment fan-out, goal scheduling, or todo dependency rules.

## Shape

The goal subsystem feeds the existing Neo attention sweep and delivery queue. It reads the existing goal, journal and todo facts; no new timer, counter column or migration is needed. Goal-specific event kinds and rendering use the existing pack attention hook, keeping goal rules out of Neo core.

Both wakeups go to Neo, not directly to the human. Existing attention delivery supplies durable, deduplicated messages.

## 1. Wake Neo when goals have no active work

During the existing attention sweep, emit one coalesced `goal.idle` event when both conditions hold:

- No todo is doing or runnable under the existing queue planner and pack waiting rules.
- At least one active goal belongs to Neo or one of its goal sessions. Include each goal's id, title and `nextSteps`, including goals whose list is empty.

Paused, blocked, waiting-on-human, held and unapproved todos do not make Neo busy. A doing or runnable todo suppresses the event. Paused, completed and archived goals do not create one.

Recompute doing and runnable at every attention sweep from current queue capacity and asynchronous pack waiting facts; do not hook todo mutations. Store one `goalIdleSince` timestamp in the default Neo session's existing metadata. A sweep that observes work or no active goals clears it. An idle sweep sets it to the current time only when absent, and otherwise retains it. Restarts preserve the recorded state.

An idle episode is a run of consecutive idle sweep observations. A doing or runnable interval wholly between sweeps does not invalidate it; the daemon has no durable fact from which to reconstruct that interval. The contract is continuous observed idleness, not a guarantee to restart reminders for every transient eligibility change.

The event uses `goalIdleSince` as `since`, not goal-update time. A later episode observed after a busy sweep gets a fresh timestamp even if its goal text is unchanged.

Use the existing attention dedupe and a 1, 4 and 24-hour reminder ladder while the same idle episode persists. Unchanged goal content produces the same UUID. Changed content may produce a new message, but retains the episode's `since`, so it cannot reset the ladder or duplicate an unchanged reminder. Do not emit one event per goal.

Add this guidance to Neo's system prompt:

> This wakeup means no todo is doing or runnable but goals remain active. Read the listed goals and dispatch concrete next steps that existing authority covers. Do not reopen work that waits on the human. If a goal has no actionable next step, update its next steps or ask for the missing direction. If none can advance, publish one summary of what remains and why; do not repeat an unchanged summary on later reminders.

## 2. Escalate three ineffective goal work runs

A work run is a goal journal entry whose `runId` starts with `schedule:`, not a daily `goal-review:` entry. For goals owned by dedicated goal sessions, derive the streak from consecutive work entries classified as having no effect. Review entries neither increment nor reset this work-run streak.

Classify trimmed `effect` case-insensitively. `no` and legacy values beginning `nothing moved` count as no effect; every other existing value breaks the streak rather than guessing that it was ineffective. Only for goals owned by dedicated goal sessions, a new work-run `runId` requires `effect` to be `yes` or `no`, matching the existing review contract; retrying an existing legacy entry keeps its original compatibility. Neo-owned goal work wakes keep their existing free-text effect contract. This accepts historical stall entries without a data migration.

Detect the third consecutive no-effect work run inside `goal.journal.append`, not in a later attention sweep. Commit the third journal entry and its deterministic `goal.work_no_effect` delivery job in the same SQLite transaction. The existing job queue owns delivery and restart recovery, so an interruption cannot leave a committed third entry without its wakeup. A later effective entry starts a new streak but cannot erase an already queued event.

Key the event to that third journal entry and include the goal id, title, current next steps, and the three entries' `done` and `failed` text. One streak produces one wakeup, and a later streak gets a new key. Retrying the same `runId` and event UUID stays idempotent.

Keep daily review behavior unchanged, including its existing pause-and-ask path. Three ineffective work runs wake Neo but do not automatically pause the goal or open a human card.

Extend the goal-session prompt:

> Append every work run with `effect: "yes"` or `effect: "no"`; use `no` when nothing moved. Do not spend a work wake only rechecking a blocker when another next step can advance. Do that step with your own tools, or return it to Neo for dispatch. Continue to keep ordinary work-run reports out of Neo; the daemon escalates the third consecutive no-effect run.

Extend Neo's prompt for this event:

> Three work runs had no effect. Read the goal and the cited journal entries, then change the approach or dispatch an unblocked next step. Ask the human only when every remaining step needs new authority or direction.

## 3. Fall back to observed Claude Desktop identity

Keep a complete `work_started_sessions` identity authoritative for non-configurable adapters. Only when that record has none of `provider`, `model` or `effort` may `recordedIdentity` use the session status already returned by the adapter:

- `model` and `effort` come from the latest assistant transcript identity.
- `provider` comes from the adapter's fixed provider, `anthropic` for `claude-desktop`.

A partial started identity is never supplemented from the transcript. If any recorded field conflicts with the request, keep the existing mismatch refusal. If none conflicts but required fields are missing, refuse with `incomplete recorded identity`; this prevents an observed value from masking a known conflict.

Do not write the fallback back to `work_started_sessions`, backfill old rows, or trust caller-supplied identity as a substitute.

The resulting refusal distinguishes absence from mismatch:

- A complete fallback that matches the request allows the send.
- A complete started or observed identity, or any present field in a partial started identity, that differs keeps the existing `does not run provider …` refusal.
- A wholly absent started identity still missing model or effort after the transcript read returns `identity_required` with `no recorded identity for <adapter>:<session>; start a fresh worker for new todo work.`

This preserves the gate for known mismatches while allowing pre-identity sessions with observable runtime facts to receive work.

## Done when

- An idle Neo with an active goal receives one actionable wakeup within one attention sweep; work observed at a sweep suppresses it and starts a fresh episode on the next idle sweep, while unchanged idle sweeps and restarts do not duplicate it.
- Two ineffective work runs stay quiet, the third atomically records and queues a Neo wakeup with the recorded reasons, including legacy `nothing moved` entries. An effective run before the next sweep does not lose that event. Daily reviews behave as before.
- A wholly unrecorded legacy Claude Desktop session with observed model and effort accepts a matching send. A known mismatch, including one in a partial started identity, is still refused, and a session without observable identity gets the explicit `no recorded identity` reason.
