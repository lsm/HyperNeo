# Card answer logs

Use the isolated daemon and synthetic reply card in `card-answer-reply.ts`.
Set `structuredLogFilePath` to `join(run, 'data/daemon.jsonl')` in the config
overrides. Use a fresh run and keep the disposable credential inside it.

1. Send the answer over the local WebSocket. Repeat it after acceptance.
2. Send an empty input to the same operation and expect an RPC error.
   Read the question with `neo.question.get` as a control.
3. After daemon cleanup, read the structured log.

```sh
jq -c 'select(.message == "neo.question.answer.reply") | .metadata' "$RUN/data/daemon.jsonl"
```

Expect exactly three records in order, with reply/accepted, reply/rejected
and unknown/error as the cardKind/outcome pairs. Each elapsedMs measures
request dispatch through reply send. Only those three fields, the [stage timings](card-answer-stages.md) and the logger's
argTypes belong in metadata. Check that no card content or identifiers appear.
