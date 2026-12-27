# Delivery proof regressions

Run each proof separately using [Verify](../SKILL.md). Claude delivery and
loopback operations transport use disposable homes without provider credentials.

- Run [Claude delivery](claude-desktop-b1.md). After two stopped sends, inspect
  the last RPC and native events. A helper-only check fails even though Open
  returns a link for the original worker resumed in the background.
- Run only the loopback section of [operations transport](oxap-operation-transport.md).
  After the worker receives its report receipt, the assigning Neo has one
  matching note. Looking in the ordinary mailbox finds none.
- The [hub loss](oxap-hub-loss-toast.md) browser proof requires a pinned native
  OXAP binary and a real Codex CLI signed in to ChatGPT. Only the CLI receives
  the signed-in home. The daemon and hub keep their isolated home and database.
  The first matching alert can show only the exit and stderr heading.
  The dismissible notification must include the diagnostic. Send must remain
  clickable at both widths and the next submit must show the recovery reply.
