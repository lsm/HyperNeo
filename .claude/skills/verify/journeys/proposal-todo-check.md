# Approval before dispatch

Run the [large proposal journey](matter-title-read.md) with the isolated daemon.
After the first card appears, adding work before approval must return
`proposal_todos` and leave no open matter. Check that the title lookup count
remains zero outside the transaction and one inside. Compare `todoCheckMs`
on the same history. Retrying the original proposal must reuse its card.
