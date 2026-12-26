# Jobs left by the removed Claude Desktop bridge are closed

Build web first (the launcher waits for `/`), then:

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/claude-desktop-bridge-retirement.sh 9313
```

Pass: the seeded waiting job turns `dead`, one mailbox notice names it, and the
script ends with `PASS:`.
