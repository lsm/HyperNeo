# Codex async question reaches Neo

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper writes
a synthetic Codex state database and rollout under its disposable HOME and needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-turn-question.ts
```

A todo-linked Codex thread ends its turn after `request_user_input_async`. The real
`work.status` returns `needs_you` with the question as `waitingFor` and a
`turnQuestion` carrying the title, options and call id. A real `NeoService`
refresh puts exactly one note with the question and options in Neo's mailbox.
`neo.question.ask {kind:relay,todoId}` opens a linked card and holds the todo.
When the rollout records the matching `<send_user_message_question_reply>` and a
finished turn, the next refresh retires the card and status reads `done`. An
ask still inside a running turn keeps the turn `running`.

Evidence is `observed.json` and `proof.log`.
