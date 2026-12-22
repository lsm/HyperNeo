# A stopped Desktop starter is told to Neo once, at once

Use it when the release sweep or the starter refusal changes.

1. Start a test daemon (own data dir, `NODE_ENV=test`, no provider keys) with a
   finished todo whose Claude Desktop worker is unarchived, and make the
   archive answer `not_delivered` with the Desktop starter refusal.
2. Run one release sweep, then a second. Expect the pending reason
   `starter_not_running` on the todo, one Neo notice on the first sweep that
   names the human step (send the HyperNeo starter one word), and none on the
   second.
3. Finish a second todo with a Desktop worker the same way and sweep. Expect
   no new notice while the first one is unanswered, and both workers archived
   within a sweep or two once the archive succeeds.

Before step 1 with real Desktop: leave the unarchived starter stopped (no
process in `claude agents`). Archive of a finished Desktop worker must import
the starter again, fire its start hook and archive the worker with no human
word; the notice above appears when no starter is running at that moment (a starter made in the same call is refused at once); the 10-minute retry then wakes it.
