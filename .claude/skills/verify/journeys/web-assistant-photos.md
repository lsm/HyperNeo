# Assistant and Neo message galleries

Use the isolated daemon and browser pairing from [session photos](web-session-photo-row.md).
In a scratch copy of the seed, replace the assistant tool call with a text block
and two distinct PNG image blocks. Omit the tool result.

1. Open the session. Find the assistant message by its caption. Check that two
   photo buttons appear above it. The feed may supply placeholder thumbnails.
2. Open the second button. Check that the full second image loads at `2 / 2`.
   Press ArrowLeft for `1 / 2`, then Escape to return to the message.
3. Open Neo chat on the same isolated daemon. Attach both images in one send
   using the file input. Repeat the gallery checks on the sent message.

Capture both rows and galleries before shutting down the isolated daemon.
