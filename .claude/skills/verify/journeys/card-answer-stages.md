# Card answer stage attribution

Use the [card answer log journey](card-answer-logs.md) in a disposable source
tree. In that copy only, await a 300 ms timer before the synthetic question's
getQuestion read in NeoService.matterGuard. Run the isolated WebSocket proof.
Expect one accepted reply with lookupMs at least 300 and no similar increase in
writeMs, sendMs or maxLagMs. Confirm the saved answer. Discard the copy.

- waitMs covers hub dispatch through operation entry, excluding matter lookup.
- lookupMs includes the async matter lookup and synchronous question read.
- writeMs covers the transaction including policy checks, save and enqueue.
- otherMs covers remaining processing including result validation.
- sendMs runs from the first transport send attempt through completion.

These five durations sum to elapsedMs within 0.03 ms of rounding. maxLagMs
overlaps them. It estimates the largest excess over a 20 ms timer interval,
including the final partial interval. It cannot measure time before hub dispatch
or delivery to the client.
