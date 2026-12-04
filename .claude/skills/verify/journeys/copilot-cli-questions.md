# Owned Copilot CLI prompts

Follow the shared isolation setup in SKILL.md. Run from the worktree root.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence .claude/skills/verify/copilot-cli-questions.ts
```

The isolated daemon talks to the pinned SDK and a framed JSON-RPC fixture that
writes native journal records. Public work status exposes permission,
ask-user, and elicitation questions with the native request ID and choices.
An unrelated completion and ordinary idle leave the question visible. An
owned follow-up is accepted while a question is pending. Each prompt wakes Neo
and can be relayed to a todo-linked card. Native completion retires that card.
A matching tool completion or session abort also clears a pending question.
A long question remains readable in full while the shorter waiting label
fits the public status schema.

Save the exit code, RPC observations, SDK calls, and fixture journal. The baseline fails at the
first missing question and records an unsolicited permission rejection.
The fixed run must show all three questions and no unsolicited decisions.
The fixture uses no real account or credentials. It simulates native decisions
and does not exercise answering a prompt in a live Copilot client.
