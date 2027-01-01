# Saved tools after legacy skill writes are removed

Run `legacy-session-tools.ts` with the shared `proof-run.sh` wrapper. The
fixture owns two isolated daemon boots and a synthetic MCP server.

- Save advanced settings through `session.update` with the disabled list
  omitted and then with an explicit empty list. Both saves preserve the stored
  list and canonical choices. The second save also changes an ordinary field.
- Use `session.tools.setChoice` to enable the MCP server and toggle the
  instruction. Read both choices, the frozen alias and the native Read preset
  through `session.get`. Both cached actors reflect canonical writes, and the
  task actor keeps its runtime-only MCP definition.
- Delete one saved skill and the server behind another skill. Settings still
  save, and attempts to select those definitions return `missing-definition`
  without changing either saved choice.
- Refuse main-thread preference capture and inject a synthetic SQL failure.
  Verify worker capture, rollback and a subsequent accepted write.
- Hold a choice write and issue a second choice in that session. A choice in a
  different session completes before the held write is released. Both writes
  then finish for both selected values.
- Restart the daemon and read the same saved values. Inventory remains
  `not_running` and the synthetic MCP fixture lists `navigate`.

Require wrapper exit zero and `pass: true` in `legacy-session-tools.json`.
Follow [Tools after retiring the skill setter](tools-retired-skill-setter.md)
for the browser and running attachment checks.
