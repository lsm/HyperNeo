# Confirm the submission after checking terms

Use the [stated effect journey](desktop-stated-effect.md) to drive the worker's
desktop tools against the mock host. Terms and consent checkbox ticks are sent
under the approved task, including age and details attestations. A standalone
“I agree” button, final Submit, Pay, Send, Delete and Cancel order each return
`action_needs_card`. A checkbox whose stated effect is accepting terms immediately
also needs a card. An “Accept terms and confirm order” checkbox needs a payment
card and an “Accept terms and cancel order” checkbox needs a delete card, even
when the worker states `continue`.

Run the [payment card journey](desktop-payment-card.md) to check the visible card
in the isolated web client. Three clicks change the mock checkout's checkbox
values and open no cards. Submit invoice pauses, and the single resulting card
names the invoice, lists the three checked terms and consents, and shows the
amount due. Approving it sends one click to the fake driver.
