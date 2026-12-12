# The coding sweep reminds Neo about issues nobody took

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-issue-reminders.ts
```

The helper boots a synthetic daemon on a free loopback port with a Neo session,
and watches one synthetic repository through the `pack.preferences.set` RPC. Its
issue watch started 10 hours ago. A fake `gh` on `PATH` answers only the issue
search, with three open issues: one an agent filed before the start, one an agent
filed 6 hours ago, and one filed by hand. HTTP is disabled.

It runs the real coding pack sweep from the daemon's Neo service. Only the new
agent-filed issue gets an episode and one `coding.issue_unclaimed` note held for
Neo. A second sweep an hour later reads nothing from GitHub and adds nothing while
the note waits.

Inspect `coding-issue-reminders.json` and `gh-issue-reads.log`. The human's card
(after two reminders) is in [coding-issue-card](coding-issue-card.md).
