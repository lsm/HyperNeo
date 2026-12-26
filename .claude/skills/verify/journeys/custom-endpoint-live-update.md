# A live session keeps working after a custom endpoint edit

Run the isolated daemon proof with pinned Bun from the repository root.

```sh
bash .claude/skills/verify/proof-run.sh <absolute-fresh-evidence-dir> .claude/skills/verify/custom-endpoint-live-update.ts
```

The proof creates a custom endpoint and opens a session through daemon RPC. Two
fake loopback model servers record which prompts arrive and whether the current
synthetic key was sent. After the session receives the first reply, the proof
saves a new address and key through the same RPC as provider Settings and sends
a follow-up in the same session.

Repeat in a fresh evidence directory with `--ollama` after the helper path to
exercise the Ollama Native bridge and its bearer key.

The baseline receives the first reply, then fails to receive the second.
Require exit zero, both replies in the same session, and each prompt reaching
only its corresponding server with the right key. Keep
`custom-endpoint-live-update.json`, `proof.log` and `run-status.json`.

Repeat in a fresh evidence directory with `--chat` to exercise the OpenAI Chat
Completions bridge and its bearer key.

Use `--remove-model` in a separate run to replace the only configured model.
Require the old listener to refuse connections and a new session on the
replacement model to receive its reply.

Use `--fail-refresh` to fail the first Anthropic bridge refresh after saving.
The listener must surface that failure and deliver the next model request
using the edited address and key in the same session.
