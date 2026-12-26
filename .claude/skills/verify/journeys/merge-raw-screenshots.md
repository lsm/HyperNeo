# Raw screenshots before Merge

Build web and launch an isolated daemon as in the verify skill. Run
`node .claude/skills/verify/merge-signoff-card-web.mjs "$VERIFY_PORT" "$RUN"`
with Playwright on NODE_PATH. Use only the synthetic GitHub stub.

The Swift view change must leave zero cards with no image, one image or an
unavailable second blob. Restore the second blob at the separate asset commit.
With both blobs readable, check that two After labels, two Before labels and
unrelated headings each leave zero cards. Restore the Before and After headings.
Leave an unrelated logo unreadable. Expect one card with both attachments.
Simulate an older card with only Before. The next request must retire it and
open exactly one replacement with both images. Open Before at desktop
width and After at phone width. Check that both decode and the Chinese Merge
button records one answer. The GitHub log must contain only repository API
reads for the previews.

Compare the [original card](../evidence/merge-raw-screenshots/before.png) with
the [card with previews](../evidence/merge-raw-screenshots/after.png).
