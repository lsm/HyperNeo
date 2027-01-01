# Answer a payment question after checkout changes

Use the isolated daemon and synthetic desktop host. No real purchase is made.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --payment-wait
```

Change the page under two payments. Age one payment and a delete card by one day.
The delete card expires after ten minutes. Both payments remain open.
Approve the older payment, decline the other and repeat delivery. Expect two
worker messages and zero saved clicks. Before the fix the sweep retires the payment.

Check the approval message asks the worker to compare the current amount,
currency and payee and verify the purchase remains unpaid. A mismatch requires
a new question. A prior or uncertain charge must stop payment.
