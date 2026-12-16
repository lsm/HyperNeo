# Recover mirrored issues without blocking owner reads

Run the [coding issue tracker journey](coding-issue-tracker.md) in a fresh
evidence directory. The recovery daemon seeds 20,000 completed matters and
looks up the original parent and child by marker. The first direct owner
read on the main connection incurs a modeled 350 ms delay.

Compare `lookupMs` in `tracker-owner-reads.json` before and after. Require
`direct` to be zero, the same issue references, one parent creation and
a successful recovery exit. All GitHub operations use the synthetic fixture.
