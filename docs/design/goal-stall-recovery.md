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

Use the existing attention dedupe and a 1, 4 and 24-hour reminder ladder while the same idle condition persists. Do not emit one event per goal.

Add this guidance to Neo's system prompt:

> This wakeup means no todo is doing or runnable but goals remain active. Read the listed goals and dispatch concrete next steps that existing authority covers. Do not reopen work that waits on the human. If a goal has no actionable next step, update its next steps or ask for the missing direction. If none can advance, publish one summary of what remains and why; do not repeat an unchanged summary on later reminders.

## 2. Escalate three ineffective goal work runs

A work run is a goal journal entry whose `runId` starts with `schedule:`, not a daily `goal-review:` entry. For goals owned by dedicated goal sessions, derive the current streak from consecutive work entries with `effect: "no"`. Review entries neither increment nor reset this work-run streak.

On the third consecutive no-effect work run, emit `goal.work_no_effect`. Key it to that third journal entry and include the goal id, title, current next steps, and the three entries' `done` and `failed` text. One streak produces one wakeup; an effective work run resets it, and a later streak gets a new key. Retrying a journal append with the same `runId` stays idempotent.

Keep daily review behavior unchanged, including its existing pause-and-ask path. Three ineffective work runs wake Neo but do not automatically pause the goal or open a human card.

Extend the goal-session prompt:

> Do not spend a work wake only rechecking a blocker when another next step can advance. Do that step with your own tools, or return it to Neo for dispatch. Continue to keep ordinary work-run reports out of Neo; the daemon escalates the third consecutive no-effect run.

Extend Neo's prompt for this event:

> Three work runs had no effect. Read the goal and the cited journal entries, then change the approach or dispatch an unblocked next step. Ask the human only when every remaining step needs new authority or direction.

## 3. Fall back to observed Claude Desktop identity

Keep a complete `work_started_sessions` identity authoritative for non-configurable adapters. When that record is missing or incomplete, change `recordedIdentity` to use the session status already returned by the adapter:

- `model` and `effort` come from the latest assistant transcript identity.
- `provider` comes from the adapter's fixed provider, `anthropic` for `claude-desktop`.

Do not write the fallback back to `work_started_sessions`, backfill old rows, or trust caller-supplied identity as a substitute.

The resulting refusal distinguishes absence from mismatch:

- A complete fallback that matches the request allows the send.
- A complete started or observed identity that differs keeps the existing `does not run provider …` refusal.
- Missing model or effort after both reads returns `identity_required` with `no recorded identity for <adapter>:<session>; start a fresh worker for new todo work.`

This preserves the gate for known mismatches while allowing pre-identity sessions with observable runtime facts to receive work.

## Done when

- An idle Neo with an active goal receives one actionable wakeup within one attention sweep; doing or runnable work suppresses it, and unchanged sweeps do not duplicate it.
- Two ineffective work runs stay quiet, the third wakes Neo with the recorded reasons, and an effective run starts a new streak. Daily reviews behave as before.
- A legacy Claude Desktop session with observed model and effort accepts a matching send. A known mismatch is still refused, and a session without observable identity gets the explicit `no recorded identity` reason.
