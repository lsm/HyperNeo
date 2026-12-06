# A long assistant turn keeps its original prompt

Build web and use the shared isolated setup in SKILL.md. Run the browser
fixture against a synthetic Neo work session with 25 short exchanges followed
by a turn containing 60 tool calls and 60 thinking blocks.

```sh
NODE_PATH=<Playwright modules> VERIFY_BROWSER=<Chromium executable> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/logical-session-messages.ts
```

Open the work session from its Neo publication. The original prompt and the
running summary belong on the first page. The summary shows 60 tool calls and
60 thinking blocks. Expanding it reveals all 60 calls. Inspect `observed.json`,
`session-window.png` and the wrapper's exit status. The fixture closes the daemon
and browser and uses no provider or real session data.
