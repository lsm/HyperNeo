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

Pass requires wrapper exit 0. The evidence JSON records the observed answers
and the membership flags.

The helper also reads a stored start answer, fits a coded Chinese record, and
seeds 10,000 historical answers plus 31 recent ones. It checks the actual
query plan uses the partial index, the two answers at the cutoff are ordered
by ID, the same 30 survive reload, and the wire payload fits the byte limits.

For web, build `packages/web` from the current tree. Set `VERIFY_BROWSER` to
an installed Chromium executable and `NODE_PATH` to a directory containing
the Playwright dependency. Run the same command with a fresh evidence
directory. The helper pairs a synthetic human browser through `/pair` and
serves the build against the isolated daemon.

Inspect `answered-timeline-en.png` and `answered-timeline-zh-Hans.png`. A's
faint line comes before the human message and B's after it. C's publication
keeps its anchor and the timeline shows one line for the answer. The two
`answered-work-*.png` screenshots show that clicking B opens its card in
Work. Both languages retain A, B and C after reload. A second browser pass
checks that **Load earlier** reveals the older records in the same set of 30
after each reload. Keep the screenshots, `answered-web-*.json` and
`run-status.json` together.
