# Probe sessions archive with their worker

A worker that checks Desktop or Remote Control behaviour opens throwaway
sessions. Open them in a folder under the Scratch path from the worker's
Runtime Location brief (`<workers>/work/scratch/hn-<key>/...` under
`~/HyperNeo/Workers`) or its Build output
path. When the worker's todo finishes and the release sweep archives the worker,
it finds open sessions in those folders, records each as a released worker owned
by the todo and archives it before the worker. A probe its adapter cannot
archive (`unsupported`, such as a plain `claude -p` session) is skipped and
does not hold the worker's release. A probe opened anywhere else is not the
worker's and stays open; archive it yourself.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-probe-sessions.ts verify
```

The helper boots an isolated daemon and seeds one finished todo on a HyperNeo
worker, a HyperNeo session in the worker's scratch folder and one in an unrelated
folder. It moves the driver refresh job to now and waits for the worker archive.

End state in `todo-release-probe-sessions.json`: the worker and the probe are
`archived`, the unrelated session stays `active`, and the probe's
`work_started_sessions` row has `claimedBy` set to the todo and archive reason
`todo release`. On code without the probe step the probe stays `active`. No
model, provider or real data is used.

Run it again with `archived-first` in place of `verify`. The worker is then
already archived after its todo finished, as it is while its folder cleanup is
pending. Expect the same end state: the open probe is still archived.
