# Refresh a worker with earlier turns

Run the [worker status reply journey](worker-status-reply.md) with
`turn-history` after `plan-signoff preview-worker`. The running worker returns
two turns from before the current dispatch. Include delivery input reads in
the modeled 350 ms delay and the direct read count.

Require positive replyMs, zero replyReads and unchanged plan and job IDs.
The stale draft must still be rejected and the journey must exit 0.
