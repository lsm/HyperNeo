# System prompt text from an extension, on and off

Prove which system prompt each kind of session starts with, through a real daemon. A
scripted model records the prompt, so no provider is called. Run both modes, each with a
fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/system-prompt-extension.ts
done
```

Both `system-prompt-extension.json` files must show `pass: true`.

- Both: a plain chat's prompt has the runtime location and no Space text.
- On: a Space agent and a direct task worker are each told their Space, their role, the
  standing instructions and the operations they can list, once. Only the agent also gets
  the memory and database sections.

Each prompt is saved as a text file with run paths and ids replaced. To prove a refactor
changes no wording, run the script on the base commit too and `diff` the text files.
