# Answered-card records

Run from the source tree with the pinned Bun and dependencies installed:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/answered-card-records.ts
```

The helper starts an isolated daemon and drives the local and paired WebSocket
RPCs. It answers two cards by button with a human message between the answers,
then quotes a reply card in chat and records that answer through
`neo.question.recordReply`. The snapshot shows all three answers in
chronological order, including the child whose parent is off the ask page and
the reused goal ask. A card from another conversation and an agent-resolved
card are absent. It checks the open-card membership flags, the `neo.open`
result, both paired human/relay request orders, and the Neo MCP result. The
first MCP read has a legacy Neo binding and no conversation row. It checks all
six membership flags and confirms the read leaves that row unreserved.

For a repository rename, run this on both the base and the change. Compare the
observed answers and flags. Run the [settlement journey](neo-ask-settlement-activation.md)
on the change to exercise both public field shapes with the legacy repository import.

Pass requires wrapper exit 0. The evidence JSON records the observed answers
and the membership flags. Confirm its recorded daemon port is closed after the
wrapper returns.

The helper also reads a stored start answer, fits a coded Chinese record, and
seeds 10,000 historical answers plus 31 recent ones. It checks the actual
query plan uses the partial index, the two answers at the cutoff are ordered
by ID, the same 30 survive reload, and the wire payload fits the byte limits.

## Web timeline

Build the current web tree with `cd packages/web && bun run build`. From the
repository root, use the [shared browser setup](../SKILL.md#launch) and run both
locales with separate fresh evidence directories:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE_EN" .claude/skills/verify/answered-card-records.ts --web en
bash .claude/skills/verify/proof-run.sh "$EVIDENCE_ZH" .claude/skills/verify/answered-card-records.ts --web zh-Hans
```

The paired browser loads the public Neo chat from the built app. The first
answer precedes the human message, the second follows it, and the quoted reply
has one faint answer line. Click the second answer to open its question in Work,
then reload to see the same timeline. Review `timeline-*.png`, `work-*.png`,
and `reloaded-*.png` against the signed design.

Web paging now reads the timeline RPC; use the [timeline browser journey](neo-timeline-web.md) for paged history. The `recent` stage below describes the retired snapshot window.

In the 31-answer fixture, the first page hides previews before its oldest loaded
message. Load earlier reveals the full set of 30 in order and the original
card-reply line for the answer that aged out. A reload restores the first page,
and loading earlier again reveals the same 30. The two browser stages
write their observed text and IDs to `answers-*.json` and `recent-*.json`.
