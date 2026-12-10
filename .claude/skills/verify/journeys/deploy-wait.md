# Reserve an idle daemon restart

Run `bash .claude/skills/verify/proof-run.sh <fresh-evidence-directory> .claude/skills/verify/deploy-wait.ts`
on the authorized build host with the pinned Bun runtime. The wrapper supplies an empty HOME,
NODE_ENV=test and disposable data. The daemon chooses a random loopback port and the journey
refuses the production ports. External fetches are refused.

The authenticated CLI must refuse a reservation during an open microphone stream, an audio
listener between captures, queued or playing speech, a busy Neo turn, and a running headless
worker turn. The journey dispatches `work.send` through the isolated daemon to a synthetic
Claude CLI child. It expects `worker_busy` after the input receipt while the child is still
running. After the child exits, a terminal speech ack and a text-only listener permit one fake
restart. When reservation wins the race, voice starts and listens return updating, a Neo input
stays durably queued, and a second worker dispatch spawns only after the lease expires. The
second dispatch must receive a delivery receipt.
That second child keeps running, so the next update is refused with `worker_busy`, refused again
just before five minutes on an advanced clock, and granted at five minutes with the child alive.
`desktop-worker-restart.md` proves the cut turn is continued after the restart.
A settings probe refuses during the lease, and an expired stream cannot revive through chunk
or begin final transcription through stop.
The unit regressions also cover unavailable state, expiration and session-socket authorization.

Require `passed: true`, fourteen cases, two fake restarts and a zero wrapper exit. The journey closes
its socket and daemon in finally. The coordinator's bounded wait and real deployment are the
subsequent rollout step after this command is live.
