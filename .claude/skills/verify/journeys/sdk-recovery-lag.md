# Read a session during SDK transcript recovery

Run in fresh evidence directories on an isolated test host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/sdk-recovery-lag.ts
bash .claude/skills/verify/proof-run.sh "$CONTROL" .claude/skills/verify/sdk-recovery-lag.ts --control
bash .claude/skills/verify/proof-run.sh "$NO_LINKS" .claude/skills/verify/sdk-recovery-lag.ts --no-links
```

The daemon stubs provider startup and resumes a manual session whose transcript is in the last of 10,000
synthetic project folders. The first run models a 1,250 ms directory read.
The control adds no storage delay. The third run also rejects hard links and checks that no staging file remains. All runs must scan once, return session.get
within 250 ms of starting recovery, and preserve identical transcript bytes in
the source and destination. The modeled wait tests responsiveness and cannot
establish the cause of a particular production stall.
