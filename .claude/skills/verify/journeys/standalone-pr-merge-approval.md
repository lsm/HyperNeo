# Standalone PR merge approval

Follow the shared [Verify](../SKILL.md) setup, including the pinned Bun and a
fresh web build from this checkout. Use a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --standalone-merge-card --web
```

The helper starts an isolated daemon on a free port. Its GitHub stub serves an
open PR and its exact head, with no corresponding tracking receipt, todo or
matter. Neo asks for a typed approval through MCP. The returned card belongs to
that Neo session, and a paired browser finds it in the Inbox with a Merge
button and the server-declared removal action. The browser presses Merge and
the card leaves the open queue. The human reader returns the answer and the
verified head. The separate repository sign-off gate remains in effect.

An identical retry returns the same card. Changed choices or a new head
replace it without consent, and a later push
retires the replacement through the pack sweep. Neither records an answer.
The driver also rejects explicit scope on an untracked approval and rejects a
standalone answer once a todo tracks that PR. When a plan takes ownership,
an attempted answer retires the standalone card without consent.
It checks that a push retires an
old card without consent, asks and answers fail when the current head is
unreadable, and a human discard records a reason and queues a reissue notice
without an answer. Neo's normal retirement remains blocked.

Keep `standalone-approval.png`, `receipts.json`, `proof.log` and
`run-status.json`. Omit `--web` for authenticated RPC without visual coverage.
The wrapper stops its daemon and removes the synthetic data. This journey
covers desktop web. Native Inbox rendering needs its own phone check.
