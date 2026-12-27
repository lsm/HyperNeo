# Add URLs to an existing evidence check

Run the [mutation planning proof](neo-todo-mutation-planning.md) in verify mode.
Send the same two URLs as in the [replacement check](todo-unsupported-urls.md)
without supplying a new check. Expect the same single ordered warning and no
check or completion label in the patch. Confirm `urlsOnlyPreservedCheck`,
`noAnnouncements` and `resourcesStopped` in the evidence.
