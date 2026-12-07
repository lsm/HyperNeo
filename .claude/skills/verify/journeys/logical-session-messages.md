# A long assistant turn keeps its original prompt

Build web and use the shared isolated setup in SKILL.md. Run the browser
fixture against a synthetic Neo work session with 45 short exchanges followed
by a turn containing 60 tool calls and 60 thinking blocks. An urgent system
input arrives halfway through the turn and stays hidden.

```sh
NODE_PATH=<Playwright modules> VERIFY_BROWSER=<Chromium executable> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/logical-session-messages.ts
```

Open the work session from its Neo publication. The original prompt and the
running summary belong on the first page. One summary shows 60 tool calls and
60 thinking blocks. The WebSocket sends 20 logical messages (40 rows: each prompt
with its turn) and no step bodies.
Expanding makes one request, reveals all 60 calls, and lets the first result
open. Load two earlier pages and confirm the original prompt is still present.

Pass `--stress` after the fixture path to add 50,000 synthetic earlier rows
and a completed turn with 4,000 calls and 128 KiB results on the first page.
The fixture records five worker measurements for each of the first page,
earlier page and expansion of the 60-call turn. Every read must stay
below 250 ms. Inspect `observed.json`, `query-timing.json`, both screenshots,
and the wrapper's exit status. The fixture closes the daemon and browser and
uses no provider or real session data.
