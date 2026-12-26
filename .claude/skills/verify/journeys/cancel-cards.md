# Cancel an open card

Build the web UI and run the isolated browser setup from [merge card scope](pr-merge-card-matter.md).

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --cancel-cards
```

Check the 22 screenshots. Web and the desktop shell share the same card component.
The inbox, matter and conversation offered Remove when the daemon advertised
discard. Promoted cards in the work list omitted it. On an unlabeled yes/no
card the old Cancel button answered no. It now says No.

| Stored kind | Examples |
| --- | --- |
| Choice | Single and multiple selection, worker relay, approval, desktop action and site, archive, setup |
| Choice | Merge, plan sign-off, design scope, rule and preference changes |
| Choice | Overdue step, matter and message, unclaimed issues and stalled pull request |
| Yes/no | Ordinary confirmation, matter proposal and desktop proposal |
| Reply | Free text |

Keep card leaves the first card open. Cancel card retires each without a selection,
answer, approval or desktop outcome. Expect one owner notice per card, one worker
notice across two delivery passes and a hold on the unstarted task.
[Protected and standalone cards](remove-open-question.md) also cover stale requests.
Native session questions already use their own Cancel action through `question.cancel`.
