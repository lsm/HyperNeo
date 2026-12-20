# Relay tunnel framing

Run this construction check using the pinned Bun runtime. It opens paired
TypeScript SDK sessions with fresh synthetic keys, sends auth and a large hub
message as one byte stream, and decrypts it into the daemon tunnel reader.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" packages/daemon/scripts/verify-relay-framing.ts
```

The log must report two messages decoded in order from more than one Noise
frame and the wrapper must exit zero. This check starts no listeners. A
relay-node run through the daemon's hub belongs to the daemon link PR.
