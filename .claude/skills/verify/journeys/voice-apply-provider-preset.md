# Voice provider preset apply

Run the daemon proof on an isolated test host with the pinned Bun on `PATH`:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-apply-provider-preset.ts
```

The helper starts an isolated daemon with synthetic voice settings and a host key
saved in the daemon's own store. It invokes `voice.applyProviderPreset` through
Neo's MCP adapter before any choice, records `openai` as the human through
`pack.preferences.set`, and checks Neo cannot set that row. It passes when:

- the first apply is refused `provider_not_chosen`;
- the apply after the human's choice fills the three OpenAI parts, mirrors them
  into the legacy `endpoint`, `model`, `streamEndpoint` and `streamProtocol`
  fields the composer mic still reads, keeps every other voice field and the
  host key, and publishes one `settings.updated` without the key;
- a second apply returns `changed: false` and publishes nothing.

Retain `voice-apply-provider-preset.json`, the proof log and the exit code.
