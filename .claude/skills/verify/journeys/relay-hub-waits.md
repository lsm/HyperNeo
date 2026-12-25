# Time queued hub messages and redial after a network change

Run the proof in [Relay v1 pairing and session](relay-endpoint-v1.md). It must
also print:

- a `Queued hub message` line: a quick message sent right after a 500 ms one
  reports `waitMs` of at least 300 and `behind: "slow"`
- the echo times after the daemon's node sockets close: about 5 seconds without
  a network change, under 3 seconds with one

In a real daemon log, search for `relay-phone`. `Relay hub message waited` is one
queued message: its wait, its method, and the message ahead of it. `Relay hub
message waits` is written when a phone stream ends, with `messages` as the total
to compare `waited` against. Times are milliseconds.

The daemon sees a network change as a change in its non-loopback addresses,
checked every second.
