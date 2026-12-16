# Standalone choices after later messages

Use the isolated browser setup in [the standalone question journey](neo-standalone-question.md).
In the synthetic fixture, insert two open choice cards with distinct IDs through
`store.askQuestion` using the root session as owner, the same human message in
`replyTo`, and an evidence check. Leave both without a matter or publication.
Send 55 later human messages so the source falls outside the first page.
Confirm the snapshot has both questions and the publication read is empty.

Open main chat in a fresh desktop browser at 1400 by 960. Before scrolling,
check that both sets of choices are in the viewport below the newest message,
once each in chat. Save a screenshot. Select the newer card's option and
verify its recorded answer. The other card must still offer both buttons.
