# Copilot CLI lookup during discovery and startup

Choose a free loopback port and a fresh evidence directory. Run with Bun 1.5.0.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/copilot-history-find.ts 9386 slow-cli
```

The fixture delays synchronous checks of the synthetic CLI on the daemon thread
by 800 ms. In observed.json, expect the external task from work.find, a successful
work.start, zero main-thread probes, both timer gaps below 400 ms and no remaining
CLI processes. Repeat with fresh destinations and modes all and protocol-four
to check owned history and delivery with both SDK versions.
