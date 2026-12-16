# Check home repository confirmation ownership

Run the [proposal eligibility journey](home-proposal-ask.md). After checking
the local decision, the fixture binds an unanswered card to the open ask.
Submitting its ID must require confirmation. Revisiting the ask must return
the proposed state without creating a remote.

The first direct question or matter lookup incurs a modeled 350 ms delay.
Compare the four requests in reads.json before and after. Require zero direct
lookups and exit 0.
