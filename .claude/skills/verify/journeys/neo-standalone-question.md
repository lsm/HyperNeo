# Ask an ordinary question without opening a matter

Follow the Verify skill to build the web bundle and select Chromium and
Playwright. Run the journey against an isolated daemon.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-standalone-question.ts
```

Send a synthetic human message through the registered operation and mark it
consumed in the fixture. Invoke Neo's question tool with that input. The
publication references the human message and the standalone card. Read the
prompt and its question in paired browser chat. A chat reply cannot add work
and the tool refusal must give the original input's ID. Click the choice in
the browser and see the selected label in chat.

On a second standalone question, read the referenced current document and the
attached handoff through their human RPC operations. Both must return bytes.
Unmentioned files and modified handoff references must be refused. Run the
daemon's sweep with the check unmet, then again with evidence. The question
must retire and queue one notice for Neo.

Keep both screenshots, the receipts and the wrapper's exit status.
