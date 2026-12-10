# Read standalone question replies in Neo chat

Follow the shared Verify skill to build the web bundle and select Chromium and
Playwright. Run the fixture against an isolated daemon.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/standalone-card-replies.ts
```

The fixture seeds three standalone publications through the repository because
Neo's question operation does not produce them in this slice. In a paired
browser, Neo chat follows the first publication from a retired card to its
replacement and shows buttons for every question. Click the custom yes button,
a choice and the one-day card. The labels must appear in chat immediately and
after reload, and the one-day card's label in Chinese on a Chinese screen. The
database must record the corresponding answers.

Keep the open and answered screenshots, the publication and answer receipts,
and the wrapper's exit status.
