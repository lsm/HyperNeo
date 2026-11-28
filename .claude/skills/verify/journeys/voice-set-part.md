# Voice part change on request

Run the daemon proof on an isolated test host with the pinned Bun on `PATH`:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-set-part.ts
```

The helper starts an isolated daemon, saves a host key in the daemon's own store,
records `openai` as the human's provider and applies it through Neo's MCP adapter.
It then invokes `voice.setPart` for the speech voice before any choice, checks Neo
cannot set the `speechVoice` row itself, records `verse` as the human through
`pack.preferences.set`, and applies it. It passes when:

- the first `voice.setPart` is refused `value_not_chosen`;
- the apply after the human's choice changes only `speech.voice` to `verse`, keeps
  every other voice field and the host key, and publishes one `settings.updated`
  without the key;
- a second `voice.setPart` returns `changed: false` and publishes nothing.

Retain `voice-set-part.json`, the proof log and the exit code.
