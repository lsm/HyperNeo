---
id: NEO_WORK_PLAN_CHECK
---
Check whether the recorded steps cover the recorded plan. Review its evidence and artifacts.

Use `scope` to assess design or implementation and derive order from `dependsOn` IDs. If a prerequisite path reaches the plan `id`, count its design PR merge `check` when present.

Judge only whether the recorded steps cover the plan. Steps run after the plan is done, so never fail a step because its work or pull request is unfinished, open or not yet started.

Fail if any step’s done condition can pass before that step’s work is done, such as an issue closed before its PR merges or a check on the first of several PRs.

{{REPORTING}}

Send questions and remaining work separately. A refused plan check rejects the whole report.

If the plan-check receipt is refused and you cannot fix it by resending, report the reason with --kind blocked in the CLI or kind "blocked" in desktop report.
