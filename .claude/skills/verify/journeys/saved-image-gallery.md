# Saved image attachments in Neo

Use the isolated browser pairing from [session photos](web-session-photo-row.md).
Before launch, run `preview-register.ts <run> seed` and use
`legacy-attachment-fixture.ts` with the seeded todo to save two distinct PNGs
titled Before and After, with report.md titled Notes between them.

1. Use `neo.question.ask` on the seeded ask with these three refs, a choice
   and a core evidence retirement condition pointing to an absent fixture file.
2. Open the question in Neo. Check both thumbnails and captions. Click After
   and check the image, title and 2 / 2. Use Left then Right to verify the
   image and title change together. Escape and open Notes to read Complete bytes.
3. Repeat with just Before. It opens with its title and no navigation buttons.
   Check the same attachment list on a publication and an expanded todo.

Save the list and open gallery screenshots before stopping the isolated daemon.

For the decode failure case, replace Notes with a PNG truncated to its first
24 bytes. Its dimensions still pass the header check. Verify that the gallery
has only two pages and the truncated file retains a link that opens its preview panel.

With both images open in the gallery, interrupt the browser WebSocket.
Page back while reconnecting and verify the same image stays open on reconnect.
Add an attachment to the same list and check the browser's artifact reads.
Only the new image should be fetched. Removing it leaves the original URLs intact.

Use a PNG larger than 4 MiB alongside a small PNG. Check that the large image
has no artifact reads until its gallery page opens. From the small thumbnail's
Open preview action, download the complete file and compare its original name
and bytes with the fixture.

Fail the first thumbnail read on the browser WebSocket without closing it.
The thumbnail should appear and open without editing the card or reconnecting.
Fail every read in a fresh browser and check that reads stop after one retry
per mount and the preview link remains available.
