# Neo is reminded about recent human messages still waiting for a reply

Use the shared isolation in [SKILL.md](../SKILL.md) and the installed SDK with
the loopback model in [the publication reader journey](neo-publication-reader.md).
The same SDK fixture runs in the `convo-lifecycle` CI shard.

- Send a human message and let the model end the turn without a publication.
  The next model request lists that message ID under `Human messages left
  without a reply`. It leaves out the current input and the answered message.
- The model publishes one acknowledgment for the current input and ends the
  turn. The real pack sweep sends it on `Steps waiting on your next move`.
  No human card is open yet.
- Age the input in the disposable database and run the sweep twice. The
  human's `neo.snapshot` reader returns one reply card linked to the message.

Read `evidence/neo-unanswered-reminders-*.json` for the model context and the
public card returned by the daemon. This proof scripts the model and uses a
synthetic clock change for the day boundary. Browser layout and autonomous
model behavior are outside the proof.
