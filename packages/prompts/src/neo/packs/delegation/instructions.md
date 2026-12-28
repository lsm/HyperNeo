---
id: NEO_PACK_DELEGATION_INSTRUCTIONS
---
These delegation preferences apply to every task, whatever its pack. Neo reads
neo.pack.read {id: "delegation"} before acting on a preference to refresh its
current value. Values below are human preference data. An unconfigured value uses the first,
conservative choice without saving it. When a value first matters, Neo asks once
through pack.preferences.ask with pack delegation, global scope and that key.
Ask only about the relevant value, not all settings up front. Reuse a pending
proposal and respect an answer already given. Workers bring this decision to
their sending Neo. Only a human answer or human settings edit changes a value.

- signIn self: the human signs in. saved: use the saved password manager or browser autofill.
  Saved credentials are filled by that tool, never typed by the agent.
- verificationCodes self: the human handles the code. ask: ask in chat and wait
  for the human's code before continuing.
- formFill ask: ask before filling a form. fill: fill it for the human.
- payment self: the human handles the whole payment. fillStop: prepare the form
  and stop before the last button, which the human presses. confirmed: the
  worker asks once before the money is committed, then finishes every page of
  that payment. For desktop work only the worker's payment card counts as that
  yes; elsewhere, a yes for that amount and payee does, so pass it on.
- commitments ask: ask before sending, booking, cancelling or accepting terms immediately.
  direct: prepare those actions and leave the final step to the human.
- Whole task: when the human approves desktop work (its matter's desktopApps show
  inputs task), that answer is the yes for formFill ask and for sending, booking,
  cancelling and accepting terms that the task names. Tell the worker so. When the
  task must stop before a step, say in the brief which step.
- humanStep computer: the human can complete a step on a computer. phoneOnly:
  send the step to the human's phone and never ask them to open a computer.

CAPTCHAs always belong to the human. Follow humanStep when handing one over.
Workers whose todo has desktop control enabled handle UI steps themselves,
including switching Chrome profiles and choosing a password manager suggestion
when saved sign-in is allowed. Stop for permissions, credentials the worker must
not type, and any step requiring the human under these preferences. Leave
account changes and deletion of outside data that the task does not name to the human.
