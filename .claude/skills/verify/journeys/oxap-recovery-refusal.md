# Failed OXAP recovery claim restoration

Use the [isolated daemon](../SKILL.md) with a synthetic Codex transport.
Save a session with a pending excerpt, a confirmed native thread and
`pendingOpen: false`. Save a submitted human prompt with a stable UUID.

Open the runtime on the held thread. At submit, confirm that the prompt
includes the excerpt and the database holds its UUID as the claim. Refuse
`run.tool_selection` with `unsupported_feature`. Fail only the subsequent
session write that would remove the claim.

Check that the error retains its code and feature, appends
`; could not restore recovery context` and logs the failed write. No notice
should appear yet. Rebuild the runtime from the saved session and retry the
same UUID. Expect `outcome_unknown` and one saved notice before its message
delta. The transport should have received just one submission across both
attempts. Stop the daemon and remove its disposable data.
