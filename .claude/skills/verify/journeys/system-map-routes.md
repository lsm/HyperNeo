# System map pipeline routes

Run `bash .claude/skills/verify/system-map-routes.sh` from the repository root
with Bun 1.4.4 and `jq` on PATH. It prints the real exported runner's ordered stages,
checks an unavailable export, and lists the source-scan coverage. The wrapper
also checks typed inline chains, expression preambles, early returns, optional
calls, direct and re-entrant queue callbacks, and returned factory methods with identifier arguments through the strict classifier.
It also checks awaited async factories with identifier arguments.
The wrapper also runs the strict verdict CLI on the current source tree and
checks that the seven operations from step 3 of the DB operation registry design
and the done-todo page, conversation reader, todo completion, Google connection
start, and project forget appear exactly once with verdict `named`.
The wrapper exits nonzero if a check fails.
It also requires the project save operation to resolve to its named runner.
It also requires both public publication operations to resolve to named runners.

For the strict registry verdict on the real source tree, run
`bun scripts/pipeline-verdict-report.ts --strict > "$RUN/verdicts.json"` and
inspect the JSON. A registered DB operation may be named by its registry key;
unregistered or ambiguous operations remain unreadable. This report does not
prove that an opaque post-pipeline callback is only a projection.
The regular verdict also checks the typed goal-session executor.
The worker checks reject a returned runner with an effectful argument.
The regular verdict also checks that the shorthand executor of `work.health`
is recognized as a named pipeline.

The route proof checks two pure inline stages in `neoFileQuestionText`, the
evidence reader and planner in `settleNeoDriverWork`, and the planner's
`decideCardLiveStatus` call and test file. It prints the elapsed time for the
settlement route on the full checkout. The CI route assertion uses a small
fixture to exercise the same labels and test links with a bounded source scan.
The regular report must resolve `device.revoke` as named, and the ratchet must
pass at the lower unreadable baseline.

Stage labels come from source analysis. It recognizes resolved calls, a set of
deterministic built-ins, schema validation and private weak-map caches. An
unresolved callback is shown as an effect. Test paths point to direct calls
resolved to the same function, including aliased imports.

Run `bash .claude/skills/verify/neo-named-routes.sh` for the eight Neo
operation runners. Each route must print its literal name, list admission
first, and expose the stages that follow. The script reports the number of
matching routes and exits nonzero if any are missing. Run
`bun run check:pipeline-ratchet` separately to verify the unreadable count.

For the Neo operation replies, run the isolated daemon over its authenticated
WebSocket with no model provider:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-named-routes-rpc.ts
```

Run it on the base and the change. It checks the snapshot revision, opening
and restarting Neo, pack instructions, session links, Front admission and
disable, empty history, and a missing retarget request. Keep the replies and
the wrapper's exit status.
