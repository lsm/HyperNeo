# Check desktop input isolation

Use an isolated Mac with a signed Desktop build, the pinned driver, two
disposable data directories and a local page that counts input events.
Keep the human desktop and clipboard out of the run.

1. Start both hosts. Only the first should publish a control socket. Stop
   it cleanly and restart the second. Confirm the second can now serve calls.
   Repeat with a driver held open during a host crash. The other directory
   must remain unavailable until the driver exits. A restart in the original
   directory must retire its recorded driver before serving calls. Hold the
   inherited lock briefly past driver exit. Confirm the same restart serves
   calls once the lock is released. On a fresh test Mac, start the first
   host with umask 077. Check that the lock mode is 0644 and a second
   account can acquire the same inode after the first host exits.
2. Through the worker, read the page with `get_window_state`. Hold a
   background action open and request cleanup of a different ended todo's
   recorded tab. Confirm no close during input and one close on the next sweep.
3. Hold an unconfirmed driver exit. Dispatch to a different app until
   `desktop_busy`. Check zero new events. Confirm Stop before continuing.
4. Change a row between read and click. Send the old `ui_tree_revision`
   with an approved card. Expect `stale_revision` and zero clicks. Change key focus before a
   foreground retry. Neither window should receive the key.
5. Return an uncertain result after a single press. Check the event count
   stays at one even for a repeatable action. Change the test pasteboard
   after a status read. Confirm clear refuses and the newer value remains.
6. Have two workers read the same named pasteboard, then let the first
   read again. The second can clear while idle. The first must read again
   before clearing. Retire the second driver after a failed read and confirm
   its old count no longer works.

The embedded host in `packages/desktop/tests/worker-drivers.py` can exercise
these boundaries with a disposable driver, named pasteboard and recorded
events. Report fixture and signed desktop evidence separately.
