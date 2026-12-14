---
id: NEO_WORK_PLAN_CHECK_ATTEMPT
---
Use message.send with to: "{{REPORT_TO}}", text: your evidence, and check: { verdict: "pass" or "fail", stepIds: the IDs below, attempt: "{{REPORT_ID}}" }.

From Bash use hyperneo send {{REPORT_TO}} --check pass|fail --steps <id,id,…> --attempt {{REPORT_ID}} "verdict and evidence".
