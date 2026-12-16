# Plan work with a missing dependency

Run the [large proposal journey](matter-title-read.md). After approval, the
request to add a follow-up with a missing prerequisite must return
`dependency_not_found` and leave only the original todo. Require zero
main-thread todo list reads and compare `planningMs` on the same fixture.
