### Model-routing pack ranks lines

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/model-routing-pack.ts 9353
```

Use a fresh absolute evidence directory and a free port. An isolated real daemon enables `model-routing` through the `settings.global.update`
door. Its `routes` and `rules` go through `pack.preferences.set`: an out-of-range
`stopAtPercent` is refused, valid lists are saved and read back. The pack then ranks lines
in that daemon's process, against its database and real provider registry. Lines come
back in the saved route order. A provider that is not installed, and Anthropic (a fresh daemon
enables no provider), are both skipped as `not configured`, so the ranking is exhausted.

`$EVIDENCE/observed.json` keeps every response and the rankings. Only synthetic data and a
temp HOME are used, and no provider key may be set. Because nothing is signed in, this
does not show holds or usage on a real provider. The unit tests cover those cases.
The same daemon rejects an invalid model tier and reads back valid tiers. With synthetic
availability, call `neo.model.rank` over RPC. The fallback catalog keeps Opus at medium
because it has no effort list. With SDK model rows, two steps select Sonnet at low,
a review selects Opus at medium, and a plan selects Opus at high. Each ranking has its own ID.
A fixed catalog keeps the original model and effort. A rule on the Sonnet
catalog ID or its alias excludes the line. An alias route sets high effort, and
context-qualified Sonnet and Opus keep their tiers. No worker starts.
