# Activate workspace.add history writes

Run proof-run.sh with lane-c-workspace-add.ts on Bun. The shared wrapper checks resources,
scrubs the environment, creates fresh HOME/data and ephemeral listeners, saves evidence
and removes owned data. No model, provider, live daemon or credentials are used.

Require real workspace.add to keep its INSERT and single-path receipt SELECT off
the main connection: self-check cached/new SQL guards, then require pass=true,
publicWorkspaceAddExercised=true and mainSqlAttempts=0. Repeated/concurrent adds
increment once each; quoted Unicode and normalized paths remain literal.

Hold a competing writer for 1.2 seconds: add remains pending, health stays
responsive, and the committed row keeps the pre-wait timestamp. This deliberate
lock wait is not a sub-250-ms write pass. Reject before post and lose a committed
reply: the caller keeps the error and does not replay; only a later independent
request increments again. Invalid directories never admit.
