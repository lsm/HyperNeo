# Relay phone detach diagnostics

Run [Relay v1 pairing and session](relay-endpoint-v1.md). When the phone app
restarts, the proof must print a `stream_generation_changed` detach with an acknowledgment
age in milliseconds or null when no send completed. The age measures the last
successful application send acknowledgment, not every SDK heartbeat. The
acknowledgment timeout is 30,000 ms. The SDK does not expose its retry timing or
identify which peer initiated a stream restart. The same callback also reports
the initial generation, so the reason alone does not prove a replacement.

Run the same proof with `--watchdog` after the stack argument. It disconnects
the phone after a completed exchange, sends another message and waits for the
real 30-second watchdog. The log must report `acknowledgment_timeout` and an
acknowledgment age of at least 30,000 ms. Do not infer the initiator of a stream
restart from this log.
