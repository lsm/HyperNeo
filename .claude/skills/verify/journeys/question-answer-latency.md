# Answer while the snapshot is slow

Use the isolated paired browser in `neo-inbox-perf.ts` on ephemeral ports.
Create two synthetic matters with one yes/no question each. Give each Yes
button a distinct label. Open Inbox and wait for both buttons to be enabled.

1. From the first answer request onward, delay outgoing `neo.snapshot`
   requests by 600 ms. Record pointer down and receipt of the matching answer
   response in the browser. Leave the answer transport unchanged.
2. Measure through the next paint after the first choice disappears and the
   second is enabled. Require less than 200 ms from reply. Capture Inbox
   at 150 ms and compare [before](../evidence/question-answer/before.png)
   with [after](../evidence/question-answer/after.png).
3. Check that chat also has no active copy. Release a stale read and check
   again. Expect one request and one persisted answer.
4. Refuse the next answer. Check the notice and retry the same card.
   Accept the retry and fail the refresh. The error should be visible and
   the accepted choice should remain unavailable.

To verify both screenshot links even when a text diff omits binaries, run
this from the repository root at the reviewed commit. Expect two nonzero
blob sizes, then open each image and check that it shows only synthetic data.

```sh
git ls-tree -l HEAD .claude/skills/verify/evidence/question-answer/{before,after}.png
```
