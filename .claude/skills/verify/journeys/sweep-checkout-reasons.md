# Saved sweep reasons

Run the [hourly cleanup journey](work-cleanup-sweep.md). Read the completed
job result even when no cleanup note was sent. Check that the unowned worker
and failed listing have their original reasons. Under `kept.shared_without_worker`,
look up the shared Claude and Codex directories by `workerWorkKey(path)`.
Neither human path should appear in the receipt. Both folders must survive.

Run the [Desktop recovery journey](claude-desktop-wake-recovery.md) with its
synthetic logins. An archive under the wrong login must return
`desktop_login_mismatch`, leave the worker open and send no helper request.
The release refresh retries after ten minutes through the same admission checks.
