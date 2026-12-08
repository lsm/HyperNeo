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

## Attended runtime compatibility

Pass the exact signed-in CLI executable (or its local authentication launcher)
and an available model that supports medium effort. This spends two model turns
on synthetic prompts. The daemon still runs with a disposable HOME and DB, a
refusing GitHub CLI stub, and no provider keys. Only the selected Copilot process
uses existing sign-in, and the SDK gives it a disposable state directory.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/copilot-cli-questions.ts --attended /absolute/copilot MODEL
```

If the CLI relies on a signed-in `gh` on the parent PATH, use a local launcher
that provides that PATH and the sign-in home to the Copilot process only.
Keep the SDK-provided `COPILOT_HOME` and never copy or print credential files.
Run once with installed CLI 1.0.114 (SDK 2.0.9), and once with the bundled CLI
1.0.112 (SDK 1.0.34) when changing shared lifecycle behavior.

The public start must finish with `pong`. Send a follow-up through the same work
reference and observe a native question and its choices at `work.status`.
Verify a Neo wake, an open question card, and its retirement after `work.stop`
returns stopped. The wrapper saves the exact CLI version, RPC observations, and
native journal and removes the isolated daemon's data after shutdown.
