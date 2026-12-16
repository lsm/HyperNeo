# Change the topic of an approved matter

Run the [large proposal journey](matter-title-read.md). After the retry,
the topic edit must return `Review` and the original todo exactly once.
Confirm the stored todo list is unchanged, compare `topicMs` on the same
fixture and require zero main-thread todo list reads.

The fixture also settles another matter immediately before the topic update.
Check that the edit returns `ask_settled`, leaves the topic unchanged and
reports `ok: false` alongside `raceMs`.
