# Verify desktop clipboard metadata, clearing and saving

The person's own pasteboard is never read: the fixture uses a named one.

Build the host fixture as in `desktop-driver-private-channel.md`. On a Mac run:

```bash
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_copy_counts_a_real_named_pasteboard_change_without_reading_content \
  WorkerDrivers.test_saves_clipboard_to_a_new_private_file_before_clearing \
  WorkerDrivers.test_reports_and_saves_text_after_a_larger_first_format \
  WorkerDrivers.test_clipboard_observations_belong_to_each_worker \
  WorkerDrivers.test_an_approved_clipboard_card_acts_only_at_its_count_and_destination
```

An approved card's request carries the card ID, the change count and the
resolved save destination outside the worker arguments. Desktop then acts
with no dialog, even while the person is present. It refuses a different
filename or argument shape (`card_mismatch`) and a missing or stale count
(`clipboard_changed`) without changing the pasteboard. A pasteboard write
right after the file is saved reports `clipboard_saved_not_cleared` with
the file kept. Clears without a card follow the old person and dialog rules.
Expect `approved_card=count_and_destination_bound stale=refused moved=refused shape=refused partial=saved_not_cleared idle_rules=unchanged`.

Status, copy observations and save all measure UTF-8 text when the pasteboard
has it and fall back to the first format otherwise. A 4096-byte custom first
format followed by 31 bytes of text must print
`mixed_formats observe=text:31 status=text:31 save=31_bytes`.

This uses a fresh named macOS pasteboard. An unlabeled click and key press
must each report metadata for an unchanged and a changed pasteboard. A press
that overwrites a nonempty pasteboard records the change without proving a
copy. With a present person, an ordinary clear or a declined secret-copy
clear leaves the pasteboard unchanged. An idle clear and a one-time approval
each empty the pasteboard. The fixture supplies the approval response.
A write before the background reply verifies
the step and suppresses retry. A write during the window check between attempts
only suppresses retry. A write before the foreground reply verifies the retry.
The pasteboard count records that a write occurred. macOS does not identify
the writer in this metadata.
Pass prints `clipboard_probe=metadata_only unchanged=unverified background=verified between_attempts=unverified foreground=verified unlabeled_tools=2 unlabeled_chromium=no_retry`.

The save fixture supplies the owner response and uses synthetic bytes. Approval
must produce a new mode-0600 file with the original bytes and an empty pasteboard.
An existing file, a dangling symlink, a traversal path and a denied approval
must preserve the pasteboard. An empty pasteboard must create no file. Expect
`clipboard_save=10_bytes mode=0600 clipboard=empty direct=needs_card existing=preserved symlink=refused traversal=refused empty=unverifiable`.

The fixture returns an unverifiable Chromium accessibility press without
escalation metadata. Even with `repeatable: true`, an unchanged
pasteboard and an idle desktop, there must be only one background attempt.
Only an explicit refusal recommending foreground delivery can lead to a retry.
Expect `chromium_copy=no_retry present=clipboard_unchanged nonrepeatable=no_retry pixel_route=no_retry background_copy=no_retry safari=no_retry`.

On an unlocked laptop with a signed Desktop build, the person's permission
to replace the clipboard, and an approved browser, open a task-owned page
with a Copy button for a synthetic value. Seed the clipboard with a synthetic
value. Read the window and call `clipboard_status` with the same worker.
Wait until the person is away and call
`clipboard_clear`. Check that `clipboard_status` reports empty metadata.
Click and check that the count increases, `was_empty` is
true, and the reply contains no clipboard contents. Save the tool replies.
For the attended secret-copy case, repeat with synthetic data while the
person is present and `secret_copy: true`. Cancel first, check that the
count and type are unchanged, then approve a new clear and check that the
clipboard is empty.

For the attended save case, use a fresh synthetic clipboard value and call
`clipboard_save` with an unused filename in the workspace. Confirm that the
prompt shows that destination. Cancel first and confirm the pasteboard and
workspace are unchanged. Approve a new save and check the byte length, file
permissions and pasteboard status. Keep the tool replies and file metadata.

For the Chromium check, start with Chrome behind another app and use a Copy
button that writes only when the page has focus. Record the pasteboard count
with `clipboard_status`. After five idle seconds, click the element token
with `repeatable: true`. For an unverifiable background
press, check that Chrome stays behind, `clipboard.changed` is false and
the pasteboard count stays unchanged.
