# Deliver a brief to a scoped nightly Neo session

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-nightly-child.ts
```

The helper starts the child directly on a fresh daemon and pauses job consumption.
It checks the persisted parent and the single queued brief after concurrent starts.
It connects to the MCP configuration supplied to the native runtime, saves a memory,
and observes that a direct publication is refused and audited against the child.
It delivers turn-state events and checks that the finished child is archived and its
old MCP grant is refused. It starts a second child, seeds a clone and a review left
ended, and reopens the isolated database on a fresh daemon. The leftovers and the
interrupted child are archived and leave `session.list`, their messages stay, and the
root, a running clone and other ended sessions are untouched. A fresh attempt launches.

Check the wrapper exit code and `nightly-child.json`. This proof exercises real
daemon persistence, mailbox admission and HTTP MCP. Turn-state events are synthetic.
The nightly schedule and provider turn have their own full journey.
