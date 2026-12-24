# Find the Relay connection state in the daemon log

Production keeps only warnings from ordinary loggers, so run this with
`LOG_LEVEL=warn`. A default test run writes no log file; set
`HYPERNEO_LOG_FILE` to a path inside the run directory.

1. Write a new, disposable `relay-endpoint.json` with an Ed25519 signing key and
   an X25519 encryption key into the isolated data directory. Never copy a real
   one, and never print it.
2. Start the isolated daemon without `HYPERNEO_RELAY_ORIGIN`. It contacts the
   public Relay, which refuses the unknown key. No sign-in is needed.
3. Search the log file for `relay-endpoint`. Expect one info line,
   `Relay is signed-out`.

A daemon that can register logs `Relay is connected`. One that cannot reach
Relay logs a `Relay is retrying` warning with the reason in
`metadata.lastError`. Without the fix, no state line is written.
