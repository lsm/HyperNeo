# Locked Use incident race

Locked Use keeps OpenAI's shipped model: unlock behind the blue cover for an authorized worker, then relock. The accepted scope is OpenAI-equivalent safety, not proofs of who unlocked, plugin versions or millisecond event ordering.

The incident has two actionable gaps. A guardian can read the still-locked state after answering Allow but before the unlock lands, then exit without a later relock. Physical owner input also does not suppress the next guardian.

## Fix 1: an answered Allow owns the exit path

The guardian records `allowAnswered` before replying Allow. From that point it treats the Mac as unlocked for lifecycle purposes, regardless of a stale lock-state read.

If the session ends or owner input interrupts it, the guardian exits only after observing the unlock and then relocking successfully. A roughly five-second cap prevents a stuck guardian: at the cap it requests an immediate lock anyway and finishes the exit path. Desktop remains Releasing until the guardian exits, so no second guardian starts in between.

The late sequence `Allow → end/input → delayed unlock → relock → exit` is covered by a headless native test with an injected lock-state source. The attended test does not try to reproduce millisecond timing. An Allow delayed beyond the cap can still unlock after the guardian exits; that residual window is the accepted cost of the bounded lock-anyway fallback, not a claim that the cap eliminates every late outcome.

## Fix 2: Desktop suppresses after owner input

Desktop owns a Suppressed state across guardians. Any physical owner input while its guardian is running, including the relock and exit path, disarms that guardian, requests the same immediate relock, and suppresses further automatic unlocks. Owner-input suppression clears automatically after at least 1 minute since suppression began and 1 continuous minute without keyboard or mouse input; a normal manual unlock with no HyperNeo guardian present still clears it immediately.

For owner-input suppression, Desktop records when that suppression starts. While in that state, its existing lock-state poll also reads `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState, kCGAnyInputEventType)`, the system-wide physical-input idle clock already used by Desktop's person-away check. When the Mac is still locked, at least 60 seconds have elapsed since suppression started, and that clock also reports at least 60 seconds, Desktop returns to Idle, allowing the next eligible worker to request an automatic unlock; it does not start a session on its own. Requiring both intervals prevents an event-tap interruption without physical input from reusing an already-idle clock. Every new physical keyboard, mouse or trackpad input resets the HID clock to zero, restarting the full 1-minute wait. This works after the guardian has exited without another event tap, watcher process, mode or setting.

A clean Desktop launch on a locked Mac starts Idle when that clock already reports at least 60 seconds. Otherwise it starts Suppressed with the same quiet period as owner-input suppression, measured from startup. On an unclean guardian exit, Desktop requests an immediate lock and transitions to Suppressed until it observes a manual unlock. A Desktop launch following an unclean Desktop exit also requires a manual unlock. A clean session without owner input does not suppress the next session. Desktop's existing single-owner gate refuses overlap.

The guardian stays per-session. Desktop, already long-lived and the only guardian launcher, holds the cross-session state; no socket, lock file or plugin protocol is added.

## Unchanged and out of scope

The plugin, authorization rule and installer do not change. OpenAI and `use-login-window-ui` remain alongside HyperNeo. There is no token, password hint, active input filter, version check or attempt to distinguish a late HyperNeo unlock from a correct password or OpenAI unlock: while an interrupted guardian is settling an Allow, an observed unlock is conservatively relocked, even if that occasionally asks the owner to repeat a correct password. Once no guardian or Allow is outstanding, normal password and OpenAI unlocks proceed.

## Attended signed-build acceptance

Record lock state, guardian exits, HyperNeo approvals and suppression transitions.

1. **Worker works and relocks.** Starting locked, a worker performs and reads back a real Calculator action behind the cover. Stop relocks, the guardian exits and Desktop returns to Idle.
2. **Owner input relocks, then times out.** During startup, under the cover and immediately after relock while the guardian is still in its exit path, move the mouse and type one or two password characters without Return; repeat with Return. Every case relocks immediately and produces zero further HyperNeo approvals until both 1 minute has elapsed since suppression and 1 continuous minute has passed without input. Input shortly before the deadline restarts the wait. After both intervals elapse, a new worker unlocks automatically without a manual password unlock.
3. **Overlap and back-to-back.** A second worker is refused while the first owns or releases the Mac. Ending with owner input and immediately requesting another session is refused with zero approvals. Two clean sessions without owner input both work and relock.
4. **Normal and OpenAI unlock.** The full password unlocks normally with Locked Use idle and while suppressed, clearing suppression immediately. OpenAI's own Locked Use works before HyperNeo, during HyperNeo suppression and after a HyperNeo session. During suppression HyperNeo denies promptly so OpenAI and the stock password branches proceed; OpenAI relocks normally and the rule is unchanged.

The Locked Use verify journey includes the delayed-Allow native fixture and these attended checks. An injected idle clock covers suppression before the deadline, resumption only after both 60-second intervals after owner input or a launch with recent input, the full quiet period after later input, and a disabled event tap whose HID clock was already idle when suppression started. Crash cases remain suppressed until manual unlock even after 60 seconds locked and physically idle.

## Rejected alternative

A permanent disarmed watcher guardian can hold the same state, but duplicates Desktop's lifetime and ownership. Token and branch-attribution designs exceed the chosen OpenAI-equivalent scope without fixing the two incident gaps more directly.
