# Schedule delivery outcomes

Use the isolated daemon setup in `schedule-retired-kind.ts`. Capture the
registered `sessionSchedule.fire` handler and the scheduler that registers
`wait_probe`. Stop job polling and open a local conversation with `neo.open`.
Use a synthetic source with a one-minute interval, a daily limit of one
and a delivery callback that records each message ID. Run the handler with
the pending job at each due time. Read history with `schedule.session.runs`.

- Fire three times. Expect the message, one limit notice, then silence.
  Newest first, history shows two budget skips and one fired run. Only the
  newest skip has a null message ID. The schedule keeps the notice ID.
- On a fresh schedule, pause through `schedule.session.pause` inside delivery
  before returning. Repeat on another schedule returning `unconfirmed`.
  Both handlers return `superseded`. Each history keeps the delivered ID with
  `fired` or `skipped_delivery_unconfirmed`, respectively. Both schedules stay
  paused with no pending job, last outcome or last message ID.

Restore the clock, close the socket and clean up the daemon in a finally block.
