# Owned Copilot CLI prompts

Follow the shared isolation setup in SKILL.md. Run from the worktree root.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence .claude/skills/verify/copilot-cli-questions.ts
```

The isolated daemon talks to the pinned SDK and a framed JSON-RPC fixture that
writes native journal records. Public work status exposes permission,
ask-user, and elicitation questions with the native request ID and choices.
An unrelated completion and ordinary idle leave the question visible. An
owned follow-up is accepted while a question is pending. A matching completion
resumes work, and abort clears the question.

Save the exit code, RPC observations, and SDK calls. The baseline fails at the
first missing question and records an unsolicited permission rejection.
The fixed run must show all three questions and no unsolicited decisions.
The fixture uses no real account or credentials.
