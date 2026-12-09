# Button-only cards stay open after chat

Use the shared Verify setup. This helper owns an ephemeral daemon and needs
no provider or model mock.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-button-only-cards.ts
```

The authenticated WebSocket sends a chat reply quoting each approval card.
The prompt still reaches Neo with its quote, the visible card stays open, and
Neo's record, retire and replace operations refuse it. The same card accepts a button
answer. For a matter proposal, Neo can cite a human reply to the current card
with `neo.matter.propose {replaces, replyTo, request}`. The reader shows the old
card retired and linked to an open card on the same matter, with the revised
text and both original labels. A missing reply or a reply to the previous card
is refused. A Yes press on the old card is refused, chat cannot answer the new
card, and adding work succeeds only after the new Yes button.

The driver checks an explicit button-only card and recorded bindings
for legacy cards, including the Coding pack's home repository proposal. It also
checks the goal confirmation cause. Numbered replies, exact options and free
words all leave an ordinary choice open. Neo can record a clear answer for that
card and receives the exact words back, with the same text stored as provenance.
On a hold card, Remove requires the button and a recorded Start releases the hold.
The helper also seeds historical chat answers on saved rule and setting
proposals and calls their apply operations. Both refuse pending chat
approvals and acknowledge already-applied decisions without rewriting current
settings. The real driver refresh consumes a historical chat Remove without
removing the todo.

The standalone fixture also verifies that only its owning Neo can retire it,
that a hold survives a refused retirement, and that both receipts carry the
owner session without an ask id.
The rule, preference, Codex setup, and Home conflict producers each open an
ask-less card. Their owners still receive a button-only refusal for chat
answers. Other Neo sessions receive the owner refusal first. The retained
Codex setup fixture reuses an attached question and settles its old ask.

Keep `button-only-cards.json`, the proof log and the wrapper's exit status.
This journey exercises daemon card operations and the driver refresh. It
does not run model turns or render clients.
