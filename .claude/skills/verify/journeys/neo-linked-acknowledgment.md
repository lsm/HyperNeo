# Neo links its first reply to the human message

Follow the shared setup and isolated SDK/WebSocket run in
[the publication reader journey](neo-publication-reader.md).

The scripted model publishes an acknowledgment, then pauses before answering.
The web publication reader must show exactly one acknowledgment with the
human input's ID in replyTo. The public ask reader must show Acknowledged
while the SDK turn is still active, then Answered after the model publishes a
linked answer. A separate input without a publication stays Read.
The baseline loses the acknowledgment's replyTo.

The SDK evidence records acknowledgments, acknowledgedStatus and messageStatuses.
The CI transport fixture also asserts this path. This covers the real SDK,
daemon and web readers. Browser layout and a model's autonomous choice to
follow the prompt are outside this scripted proof.
