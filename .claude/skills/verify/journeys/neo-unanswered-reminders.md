# Neo is reminded about recent human messages still waiting for a reply

Use the shared isolation in [SKILL.md](../SKILL.md) and the installed SDK with
the loopback model in [the publication reader journey](neo-publication-reader.md).
The same SDK fixture runs in the `convo-space` CI shard.

- Send a human message and let the model end the turn without a publication.
  The next model request lists that message ID under `Human messages left
  without a reply`. It leaves out the current input and the answered message.
- The model publishes one acknowledgment for the current input and ends the
  turn. An immediate sweep sends no reminder.
- Age the input to 25 hours in the disposable database. The next sweep
  delivers one reminder in a `Neo attention round`. Another sweep leaves
  the human's inbox empty because Neo has heard about the message only once.
- Age the first reminder by 40 minutes to include the 30-minute repeat
  interval and ten-minute batching delay. After the second reminder,
  the next sweep opens one reply card linked to the message in `neo.snapshot`.

Read `evidence/neo-unanswered-reminders-*.json` for the model context and the
public card returned by the daemon. This proof scripts the model and uses a
synthetic clock change for the day boundary. Browser layout and autonomous
model behavior are outside the proof.
