# A capped Read tells the model the file continues

Runs real session turns on an isolated daemon. The scripted model
(`read-cap-notice-api.ts`) calls Read with the input each message names, then
logs the tool result exactly as the next model request carried it. Build web
first, as SKILL.md's Launch section says.

```bash
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/read-cap-notice.sh <free port> "$EVIDENCE"
```

Expect `PASS` for all three turns:

- an 11,893-line file without a limit returns lines 1 to 1000 and the sentence
  starting `HyperNeo caps each Read at 1000 lines`, naming offset 1001;
- a 20-line file adds no such sentence;
- the long file with `limit: 50` adds no such sentence.

`$EVIDENCE/model-saw.log` keeps the three tool results. On a checkout without
the notice the first turn fails.
