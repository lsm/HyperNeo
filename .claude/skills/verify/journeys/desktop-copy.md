# Verify a desktop copy step

Follow SKILL.md for the isolated environment and pinned runtime. The daemon
journey calls the registered desktop MCP tools against a synthetic host.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/desktop-copy.ts
```

Expect `clipboard` to contain `changed`, `type` and `byte_length` on input
results, or `unverifiable` when the host cannot observe an action. An unchanged
count returns null for `type` and `byte_length` without reading pasteboard data.
The reply and audit must contain zero clipboard content. A clipboard copy described in
the task or report requires evidence. The wording check recognizes common
value copies, including tracking numbers. Reports such as “copied it” need
clipboard context in the task or a `copy_step` ID to establish what was copied.
An ordinary file copy can finish without changing the clipboard. A change from
an unlabeled action on the current todo permits an unlabeled clipboard copy report.
Explicit step IDs require their own
settled evidence. An older host's positive change flag can verify a labeled step
when the metadata field is absent. The audit entry keeps its ID and shows when the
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
The pasteboard count records that a write occurred. macOS does not identify
the writer in this metadata.
Pass prints `clipboard_probe=metadata_only unchanged=unverified background=verified between_attempts=unverified foreground=verified unlabeled_tools=2 unlabeled_chromium=no_retry`.

The fixture also returns an unverifiable Chromium accessibility press without
driver route or escalation metadata. With a `copy_step`, `repeatable: true`, an
unchanged pasteboard, and the person away, the desktop host retries once in front and
verifies the copy from the new count. An explicit pixel escalation keeps the
press in the background.
Expect `chromium_copy=one_foreground_retry present=clipboard_unchanged nonrepeatable=no_retry pixel_route=no_retry background_copy=no_retry safari=no_retry`.

On an unlocked laptop with a signed Desktop build and an approved browser,
open a task-owned page with a Copy button for a synthetic value. Read the
window, call `clipboard_status`, and click without `copy_step`. Call
`clipboard_status` again. The count must increase and the reply must contain
no text from the clipboard. Report that you copied the value. Save both tool
replies and the report receipt. Repeat with a no-op button in a fresh copy todo
and check that the done report is refused.

For the Chromium retry, start with Chrome behind another app and use a Copy
button that writes only when the page has focus. After five seconds without
physical input, click its element token with a copy step ID and
`repeatable: true`. The reply must show `clipboard_changed: true` and the
clipboard status count must increase.
