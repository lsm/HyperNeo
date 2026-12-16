# Retry an approved proposal

Run the [large proposal journey](matter-title-read.md). After approval the
fixture adds one completed todo and repeats the original request. Require the
same matter and exactly that todo, with zero main-thread todo list reads.
Compare `receiptMs` using the same history and confirm the matter still settles.
