# Verify runs release their daemon and mock

After building the current checkout's web bundle and passing the host resource
guard, run from the repo root:

```bash
bash .claude/skills/verify/run-cleanup-check.sh
bash .claude/skills/verify/run-cleanup-sweep-check.sh
```

The check launches the real test daemon and local mock through `with-run.sh`.
It checks readiness with `doctor.sh`, then lets the journey succeed, exit 42,
or receive SIGTERM or SIGINT mid-run. Observe exit codes 0, 42, 143, and 130,
with zero surviving services and zero remaining run directories each time.
On the baseline both services survived every exit. The check terminates its
own baseline leftovers and keeps its logs outside the disposable run.

The sweep check supplies a synthetic process snapshot to model three-hour-old
services. It starts real process groups and invokes the sweep through
`with-run.sh`. The stale orphan groups and a child in one of those groups
must exit. Both legacy services and their children must also exit. The active group,
recent orphan, and unrelated process must all survive.
