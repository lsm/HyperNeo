# Neo's helper has no shell, skills or web

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md). Set
`VERIFY_CLAUDE` to the absolute path of the pinned native SDK executable.

```sh
VERIFY_CLAUDE=/absolute/path/to/claude \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-helper-tools.ts
```

The helper script boots a daemon with one Neo session and one of its clones. It
starts the real SDK with the options the daemon builds for each and reads the
tools the SDK reports. Then it calls operations through each session's own
operations server.

Check the wrapper exit code and `neo-helper-tools.json`: Neo reports Bash, Skill
and the web tools; the clone reports only Read, Grep, Glob and the operations
tools, with no plugin of ours and no other MCP server. The SDK still lists its
own built-in skills and plugins; without the Skill tool the clone cannot use
them. `codes` shows `forbidden` for every operation outside the clone's list, and
something else for those on it.

No model answers: the SDK points at a loopback server that refuses every request,
and no credential is set.
