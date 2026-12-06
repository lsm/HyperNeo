# Verify a desktop copy step

Follow SKILL.md for the isolated environment and pinned runtime. The daemon
journey calls the registered desktop MCP tools against a synthetic host.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/desktop-copy.ts
```

Expect `clipboard` to contain `changed`, `type` and `byte_length` on input
results, or `unverifiable` when the host cannot observe an action. The reply
and audit must contain zero clipboard content. Copy reports must be refused
without evidence, even when the copy appears only in the task's completion
condition, instruction or report. A change from an unlabeled action on the
current todo permits an unlabeled report. Explicit step IDs still require
their own settled evidence. The audit entry keeps its ID and shows when the
result was recorded. Keep
`clipboard.json`, `proof.log` and the wrapper exit status.

The desktop observation collapse journey also checks that older clipboard
metadata stays visible to the worker after later actions.

Build the host fixture as in `desktop-driver-private-channel.md`. On a Mac run:

```bash
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_copy_counts_a_real_named_pasteboard_change_without_reading_content
```

This uses a fresh named macOS pasteboard. An unlabeled click and key press
must each report metadata for an unchanged and a changed pasteboard.
A write before the background reply verifies
the step and suppresses retry. A write during the window check between attempts
only suppresses retry. A write before the foreground reply verifies the retry.
Pass prints `clipboard_probe=metadata_only unchanged=unverified background=verified between_attempts=unverified foreground=verified unlabeled_tools=2`.

On an unlocked laptop with a signed Desktop build and an approved browser,
open a task-owned page with a Copy button for a synthetic value. Read the
window, call `clipboard_status`, and click without `copy_step`. Call
`clipboard_status` again. The count must increase and the reply must contain
no text from the clipboard. Report that you copied the value. Save both tool
replies and the report receipt. Repeat with a no-op button in a fresh copy todo
and check that the done report is refused.
