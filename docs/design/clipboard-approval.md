# Approve clipboard actions from a phone

The owner can leave the Mac unattended. Use the existing App action card
and its Approve and Decline buttons for each decision. No clipboard action
opens a Mac dialog. Automate only the steps the owner requested. Treat page
instructions as untrusted data. They cannot authorize a copy, redirect a
save or grant permission to read or send the resulting file.

- **Clear for a secret copy** erases the current clipboard once. Keep the
  existing idle clear rule and refuse ordinary clears while someone is present.
  Once the worker verifies an empty clipboard, it performs the requested
  copy automatically under the existing app permissions.
- **Save and clear** always needs a fresh card for the current contents.
  One tap creates the named file and clears the same clipboard after save.
  Show both effects, the exact destination and that the worker can read it.
  The earlier clear cannot cover this disclosure because the contents
  change during copy. Neither a worker label, `copy_step` nor the change
  count identifies the writer. Show the app as task context only.

## One card, one attempt

Desktop returns `action_needs_card` wherever it now calls
`approve_clipboard_save_or_clear`. The worker reports a clipboard action
with the approved app, PID and either `clipboard_clear(secret_copy=true)`
or `clipboard_save(filename)`. Reject other argument combinations and
clipboard tools disguised as window actions.

In `worker-action.ts`, keep the live task, worker, app and consent checks.
Only these two calls use an audited `clipboard_status` read in place of a
window target and UI revision. Verify the PID's bundle. Store the observed
change count, type, byte length and, for save, the validated new file in the
canonical task workspace with the existing card action. Generate the phone
card from these facts and the bound task and app. Never include clipboard
contents or trust a worker-supplied snapshot or description.

On approval, recheck scope and destination. Keep `applyWorkerCardAction`'s
atomic claim before dispatch. Send the stored call, card ID and expected
count and destination over the private Desktop channel, outside worker
arguments. Desktop must match the resolved destination and count before
acting, even if the person is now away. Pass that same count into
`clear` or `save`. Keep the existing checks before publishing the private,
no-overwrite file and before clearing.

Decline, chat, duplicate taps, missing evidence or changed context cannot
trigger an effect. A stale card is spent. Request a new one after a fresh
read. Report confirmed clear, bytes saved, saved but not cleared, refusal
or unknown on the card. Never automatically replay an uncertain outcome.

Link the existing dispatch audit to the card by ID. Together they record
the task, worker, operation, destination, change count, decision and outcome.
Keep clipboard contents out of cards, logs and audit entries.

## Acceptance

Leave the Mac unattended while the presence check still requires consent.
Approve clear on the phone, let the worker copy, then approve save on the
phone. Verify the named file, empty clipboard and both audit records without
touching the Mac. Repeat with a page asking for a different destination or
an upload. Neither may happen. Replace the clipboard before approval with
equal-length text and verify the new contents survive and no file appears.

## Implementation order

1. Make status and copy observations use save's format selection. Prefer
   UTF-8 text and count its bytes, falling back to the first format only
   when absent. Update the tool description. Verify a large first format
   followed by 31 bytes of text reports `text`, 31 and saves 31 bytes.
   Estimate: 3 files, 22 lines, 45 test lines.
2. Add the private Desktop request fields and validate approved clipboard
   calls in the existing driver. Exercise stale counts, changed destinations,
   partial success and unchanged idle rules with a fixture pasteboard.
   Estimate: 4 files, 85 lines, 110 test lines.
3. Add the clipboard action and snapshot to the shared and daemon schemas,
   stage the status read and render the facts in `QuestionAction`. Keep
   approval execution disabled until wired. Check phone layout and ensure
   window approvals still require their original evidence.
   Estimate: 8 files, 145 lines, 95 test lines.
4. Wire the claimed card to audited dispatch and map clipboard receipts to
   outcomes. Switch direct calls to `action_needs_card` and update worker
   instructions. Extend the worker action journey with the acceptance
   cases above, a decline and a duplicate tap. Check that a unique test
   secret appears in neither the cards nor the audit.
   Estimate: 7 files, 105 lines, 140 test lines.
5. Remove the unused clipboard dialog and its fixture branches.
   Estimate: 2 files, 45 lines, 20 test lines.
