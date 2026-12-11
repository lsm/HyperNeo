# Unclaimed issues: rules, read and storage (build)

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-issue-watch-build.ts
```

The helper boots a synthetic daemon on a free loopback port. It saves a
repository's issue watch row through `coding.issue.watch.write` and reads it
back through `coding.issue.watch.read`. An open todo titled `Fix #2` in that
repository is read as a claim.

`readCodingNewIssues` reads two synthetic GitHub pages. Of five issues, one was
filed by hand, one has the `later` label, one is assigned and one is named by the
todo; `planCodingUnclaimedIssues` lists only the remaining one. After a daemon restart the
row keeps its start, last read and the listed issue's episode, and a later plan
keeps that episode time.

Inspect `coding-issue-watch-build.json`. Nothing calls these functions in the
daemon yet; the reminders and the card are not covered here.
