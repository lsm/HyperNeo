# Answer a card during a todo sweep

Use the isolated daemon setup in `card-answer-reply.ts` with the structured log
from [card answer logs](card-answer-logs.md). Omit the delivery delay. Open a
synthetic yes/no card and connect the local WebSocket before timing.

1. Warm the gateway with `NeoTodoSessionRepository.read('neoStepFacts')`.
   Seed 1,600 other open matters with 12 completed todos each in the disposable
   database. Increase the count if the sweep takes less than 200 ms.
2. Start the same read without awaiting it. Immediately send `neo.question.answer`
   with `yes` over the connected socket. Record both completion times.
3. Require an accepted reply within 200 ms while the sweep is still pending.
   Await the sweep and check the saved answer and the server elapsed time in
   `neo.question.answer.reply`. Repeat in a fresh run with `queueFacts`.

On the baseline the question lookup waits behind the sweep. Both reads must
still complete successfully after the change.
