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
  and stop before the last button, which the human presses. confirmed: request
  an action card for the final button. With a different computer-use tool,
  follow fillStop.
- commitments ask: ask before sending, booking, cancelling or accepting terms immediately.
  direct: prepare those actions for the human. In HyperNeo Desktop, both values
  require an action card for the final step. With a different computer-use tool,
  leave the final step to the human.
- Whole task: when the human approves desktop work (its matter's desktopApps show
  inputs task), that answer is the yes for formFill ask and for booking under
  commitments. Tell the worker so. Tick terms or consent checkboxes that prepare a
  later submission with effect continue. Use one action card for the final
  submission. Sending, cancelling an order or accepting terms immediately
  also needs an action card, including when a checkbox autosaves consent.
  If a later submit is unclear, treat the tick as committing.
- humanStep computer: the human can complete a step on a computer. phoneOnly:
  send the step to the human's phone and never ask them to open a computer.

CAPTCHAs always belong to the human. Follow humanStep when handing one over.
Workers whose todo has desktop control enabled handle UI steps themselves,
including switching Chrome profiles and choosing a password manager suggestion
when saved sign-in is allowed. Stop for permissions, credentials the worker must
not type, and any step requiring the human under these preferences. Leave
sensitive account changes or deletion of outside data to the human when
the computer-use tool has no action card.
