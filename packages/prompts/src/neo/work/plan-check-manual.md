---
id: NEO_WORK_PLAN_CHECK_MANUAL
---
Report to Neo using message.send with check: { verdict: "pass" or "fail", stepIds: the IDs below }.

From Bash use hyperneo send <neo> --check pass|fail --steps <id,id,…> "verdict and evidence". In a desktop worker use report with kind "done", text and the same check object.
