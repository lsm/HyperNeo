# Confirm the submission after checking terms

Run `NODE_ENV=test bun .claude/skills/verify/desktop-terms-guidance.ts` with Bun
1.5.0 and a clean environment. It captures guidance delivered to mock Claude,
Codex and local desktop workers, and reads Neo's delegation guidance. Expect
exit zero and `guides_checked=4`. Each tells the recipient that preparatory
checkboxes may be ticked before approval of the committing action.

Use the [stated effect journey](desktop-stated-effect.md) to drive the worker's
desktop tools against the mock host. Terms and consent checkbox ticks are sent
under the approved task, including age and details attestations. A standalone
“I agree” button, final Submit, Pay, Send, Delete and Cancel order each return
`action_needs_card`. A checkbox whose stated effect is accepting terms immediately
also needs a card, including when it saves consent without a later Submit.
A consent tick without a stated effect needs approval too. The host checks the
whole checkbox label for payment wording. “Agree & pay $42.00”, “I agree to
the terms and will pay $42.00”, and “Accept terms and confirm order” need
payment cards.
“Accept terms and cancel order” needs a delete card. These controls require
cards even when the worker states `continue`.
“Submit feedback”, “Consent management” and “Agree and continue” navigation
links dispatch without a card.

Run the [payment card journey](desktop-payment-card.md) to check the visible card
in the isolated web client. Three clicks change the mock checkout's checkbox
values and open no cards. Submit invoice pauses, and the single resulting card
names the invoice, lists the three checked terms and consents, and shows the
amount due. Approving it sends one click to the fake driver.
With payment removed from the mock page, the card shows “Submission or account
change” and names the invoice being submitted.
