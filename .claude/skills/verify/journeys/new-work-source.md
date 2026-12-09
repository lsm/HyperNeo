# New work needs the human's yes

Use the shared isolated setup:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/new-work-source.ts
```

The real Neo MCP calls use `neo.matter.propose` and `neo.matter.settle`.
They refuse an untracked start, a proposal with todos and a
todo before the proposal has a matter. The human snapshot shows the standalone
approval card. A human RPC approval opens a matter for todos. A decline closes
the second proposal without opening a matter. A settled
proposal retry returns its ask_settled record without adding work. The evidence
records the replies and snapshot. An oversized proposal is refused, and a chat
reply leaves the approval or relayed-session card open until the human presses a
decision button.
Neo cannot retire either decision card. A standalone proposal can be replaced
only through the proposal tool. The relayed card keeps its existing protection.
Continuing a todo cannot send an answer in place of a pending relayed decision;
after the human answers, a follow-up can be queued.
For each remote worker adapter, a recorded message permits a notice past the
source gate; an unrelated sender is refused. The synthetic remote is unavailable,
so this checks admission and does not claim delivery.
