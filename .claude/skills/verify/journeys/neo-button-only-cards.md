# Button-only cards stay open after chat

Use the shared Verify setup. This helper owns an ephemeral daemon and needs
no provider or model mock.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-button-only-cards.ts
```

The authenticated WebSocket sends a chat reply quoting each approval card.
The prompt still reaches Neo with its quote, the visible card stays open, and
Neo's retire and replace operations refuse it. The same card accepts a button
answer. The driver checks an explicit button-only card and recorded bindings
for legacy cards, including the Coding pack's home repository proposal.
An ordinary choice still answers by number in chat.

Keep `button-only-cards.json`, the proof log and the wrapper's exit status.
The journey checks the daemon's card contract. It does not run model turns,
render clients or execute deferred card effects.
