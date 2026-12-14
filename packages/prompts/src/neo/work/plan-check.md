---
id: NEO_WORK_PLAN_CHECK
---
Check whether the recorded steps cover the recorded plan. Review its evidence and artifacts.

Fail if any step’s done condition can pass before that step’s work is done, for example a check on the first of several PRs.

{{REPORTING}}

Send questions and remaining work separately. A refused plan check rejects the whole report.

If the plan-check receipt is refused and you cannot fix it by resending, report the reason with --kind blocked in the CLI or kind "blocked" in desktop report.
