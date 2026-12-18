# Save a matter topic in the worker

Run the [topic receipt check](topic-receipt.md) with 20,000 closed matters.
Compare topicMs on the same fixture. Expect mainTopicWrites and mainTodoReads
to be zero.

A settlement after the initial read must refuse the edit. A change of owner
before the worker write must return ask_changed and leave the original topic
intact. Require exit 0.
