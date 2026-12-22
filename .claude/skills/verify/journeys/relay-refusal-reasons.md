# Report denial and expiry to the relay peer

Use the isolated setup in `SKILL.md`. Place the evidence directory in worker scratch.

```sh
NODE_ENV=test bun .claude/skills/verify/relay-refusal-reasons.ts "$EVIDENCE"
```

The proof migrates a database that still has the old relay triggers, then pins
relay peers to a pairing ticket and to two-way codes. After a ticket is denied
and a code is denied or expires, the pinned peer must still be admitted and see
`denied` on status and complete, `code_denied` and `code_expired` on redeem.
A different peer must still see `invalid_code`. The script prints each reply
and exits nonzero if one differs.
