# The Claude Desktop helper works without permission prompts

Run this against the real Claude Desktop app. It opens three disposable
sessions, so Desktop needs three free session slots. It never writes user settings.

```bash
bun .claude/skills/verify/claude-desktop-helper-rules-live.ts /absolute/fresh/directory
```

The production driver creates a helper in the fresh directory and writes its
allow rules there. The helper then works on the disposable target session.
Newer Desktop versions open a session without starting it; the output says which
kind you got. The `message` step must start such a session, deliver once and get
one reply. Expect `message`, `archive`, `reopen`, `remote control on` and `read` in the output, each
corresponding helper tool called at least once, and the final `pass` line.
Any permission prompt or auto mode refusal fails the run. `calls.json` holds
the native calls and their errors.

Turning Remote Control off is left out. Desktop always asks a person before it
cuts a link that was turned on for a session, and no allow rule skips that card.

If the helper does not open, Desktop is at its session limit and nothing was
proved. Free three slots and use a new directory.

The last line lists the test sessions. Archive and delete them in Desktop,
then remove the directory.
