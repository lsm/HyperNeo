---
id: NEO_WORK_PLAN_CHECK_MANUAL
---
Report to Neo using message.send with check: { verdict: "pass" or "fail", stepIds: the IDs below }.

From Bash use hyperneo send <neo> --check pass|fail --steps <id,id,…> "verdict and evidence".
