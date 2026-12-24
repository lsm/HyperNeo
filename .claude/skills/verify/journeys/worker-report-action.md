# Desktop worker message tools

Connect an MCP client over an in-memory transport to a server registered with
`registerOperationMcpTools` in desktop mode. Return no assignment, so the proof
cannot send a message or run a click.

1. List the tools. `report` and `ask_permission` take only text and lists of
   text.
2. Call `ask_permission` before any input. It answers that there is nothing to
   approve.
3. Call `report` with `question` but no `options`. It is refused.
