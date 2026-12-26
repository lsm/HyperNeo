---
id: message.send
---
The legacy envelope also takes agent {space, agent} in place of sessionId, and is not restricted to the caller Space. An agent target names the space by id, slug or name and the agent by id, @handle or display name; it finds or starts that agent's session, and an unknown or ambiguous name is rejected with the candidates.
