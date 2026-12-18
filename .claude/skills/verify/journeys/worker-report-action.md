# Desktop report action placement

Connect an MCP client over an in-memory transport to a server registered with
`registerOperationMcpTools` in desktop mode. Count report target lookups and
return no assignment so the proof cannot send a message or run a click.

1. Call `report` with kind `question`, text and a question with a title, two
   options and language. Put app, summary and a click call beside question.
2. Repeat with those fields directly inside question. Both calls must return
   input errors with zero target lookups.
3. Send the plain question, then put those fields and kind `account` inside
   `question.action`. Both should reach the missing assignment error, for two
   lookups in total.
