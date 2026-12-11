# The pull request sweep reminds Neo about adrift pull requests

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-pr-adrift-sweep.ts
```

The helper boots a synthetic daemon on a free loopback port with a Neo session, and
watches one synthetic repository through the `pack.preferences.set` RPC. It seeds
two open ledger rows: a conflict with no owner, past its 20-minute limit, and a
review wait past its 2-hour limit whose owner's session is archived. `gh` and HTTP
are disabled.

It runs the real coding pack sweep from the daemon's Neo service. Each row gets
`adrift_since` and one `coding.pr_adrift` note held for Neo that says nobody is
looking after it. The old one-time unowned notice is not sent. A second sweep while
the notes wait adds nothing, and the archived owner gets no message.

Inspect `coding-pr-adrift-sweep.json`. The human's card after three reminders is
covered by `coding-pr-adrift-card.md`.
