# Delivery proof regressions

Use [Verify](../SKILL.md) with disposable homes and no provider credentials.
Run each proof separately so an earlier failure cannot hide another.

- Run [Claude delivery](claude-desktop-b1.md). After two stopped sends, inspect
  the last RPC and native events. A helper-only check fails even though Open
  returns a link for the original worker resumed in the background.
- Run only the loopback section of [operations transport](oxap-operation-transport.md).
  After the worker receives its report receipt, the assigning Neo has one
  matching note. Looking in the ordinary mailbox finds none.
- Run the [hub loss](oxap-hub-loss-toast.md) browser steps with a disposable
  stdio hub and a synthetic adapter home. Have the hub write the repeated
  diagnostic to stderr and emit a shell tool start for the first submit.
  The first matching alert can show only the exit and stderr heading.
  The dismissible notification must include the diagnostic. Send must remain
  clickable at both widths and the next submit must show the recovery reply.
