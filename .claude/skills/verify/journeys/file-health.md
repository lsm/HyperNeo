# Build health during stalled file access

Run `bash .claude/skills/verify/proof-run.sh <fresh-evidence-directory> .claude/skills/verify/file-health.ts` with the pinned Bun runtime.

The isolated daemon starts a synthetic busy turn. Through the paired local socket,
`build` must report healthy and `reserve-restart` must refuse. Hold the asynchronous
data directory lookup. Expect failed health and a valid restart lease within five
seconds per command, one outstanding lookup, and refusal of a duplicate lease.
Release the lookup and expect healthy status again. Require PASS and exit zero.

A deploy caller must retain the running commit on failed health so it can request
a lease. Check PID and expiry before restarting and require healthy readback after.
The proof stops at the lease and never restarts a service.
