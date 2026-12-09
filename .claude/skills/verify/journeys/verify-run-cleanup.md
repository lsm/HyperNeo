# Verify runs release their daemon and mock

After building the current checkout's web bundle and passing the host resource
guard, run from the repo root:

```bash
bash .claude/skills/verify/run-cleanup-check.sh
bash .claude/skills/verify/run-cleanup-sweep-check.sh
```

The check launches the real test daemon and local mock through `with-run.sh`
and checks readiness with `doctor.sh`. Success, failure, SIGTERM and SIGINT
yield exit codes 0, 42, 143 and 130, with zero live processes in the service
and watchdog groups and no remaining run directory.

Before sending SIGKILL, the check changes the timezone used by the process
probe and confirms the daemon and mock still answer. SIGKILL then yields exit
137. The watchdog stops both service groups and clears the
PID files. The check removes the run directory after checking it. The age case
sets a 20-second limit and confirms both groups exit while the owner is alive.
The check keeps its logs outside the disposable run.

The sweep check supplies a synthetic process snapshot to model three-hour-old
services. It starts real process groups and invokes the sweep through
`with-run.sh`. The stale orphan groups, including the watchdog, and a child in one of those groups
must exit. Both legacy services and their children must also exit. The active group,
recent orphan, and unrelated process must all survive.
