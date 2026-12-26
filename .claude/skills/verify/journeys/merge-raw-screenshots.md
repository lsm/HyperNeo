# Raw screenshots before Merge

Build web and launch an isolated daemon as in the verify skill. Run
`node .claude/skills/verify/merge-signoff-card-web.mjs "$VERIFY_PORT" "$RUN"`
with Playwright on NODE_PATH. Use only the synthetic GitHub stub.

On upgrade, the first sweep retires open daemon Merge cards without a
comparison marker, including non-UI cards. They predate screenshot checks.
The daemon reissues eligible approvals once it checks the PR again. Non-UI
cards return as text, and UI cards wait for both previews. Answered non-UI
cards keep their approval.

Swift views, Android UI source and Android layouts must leave zero cards with no image, one image or an
unavailable second blob. The last case must report a capture failure, distinct
from missing links. Repeat the seed with a final `enterprise` argument to check
the configured host and its API response URLs. Restore the second blob at the separate asset commit.
With both blobs readable, put Before only in inline code, a backtick fence or
a tilde fence alongside a real After link. Each must leave zero cards. Then check that two After labels, two Before labels and
unrelated headings each leave zero cards. Restore the Before and After headings.
Review.swift and Overview.kt alone must allow a text card.
Leave an unrelated logo unreadable. Put six Before links ahead of the first
After link. Expect one card with five Before previews and one After preview.
Edit only the prose and check the card ID stays the same. Replace the comparison
on the same head and expect a new card. Check that a different image path
invalidates a press and that a recorded answer only covers its own comparison.
Remove the links and expect zero open
cards. Restore the grouped comparison. Simulate an older card with only Before. Replace the embedded images with plain
Before and After Markdown links to blob URLs ending in `?raw=true`. The next request must retire it and
open exactly one replacement with both images. Open Before at desktop
width and After at phone width. Check that both decode and the Chinese Merge
button records one answer. The GitHub log must contain only repository API
reads for the previews.

Compare the [original card](../evidence/merge-raw-screenshots/before.png) with
the [card with previews](../evidence/merge-raw-screenshots/after.png).

Run `coding-daemon-merge-sweep.ts merge-signoff late-ui` through proof-run.sh.
Adding UI on a second label page before the press must retire the original
card without a merge. Removing the label permits a new card on the same head.
Only its verified answer may authorize the synthetic merge.

Run `coding-daemon-merge-sweep.ts merge-signoff compose` through proof-run.sh.
Without a UI label, a pinned Greeting.kt containing `@Composable` outside UI
directories must leave zero cards and zero merges. A Kotlin data class alone
must allow the text card and one synthetic merge after approval.

Run the [review card admission journey](ui-card-decision-admission.md) too.
For a deleted Compose file, both inline and paginated file lists must lead
to a base revision lookup and a screenshot request with no open card.
