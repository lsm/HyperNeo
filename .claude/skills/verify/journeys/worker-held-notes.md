# Read pending notes after a worker report

Run the [turn receipt journey](worker-turn-receipt.md). Model a 350 ms delay
on the first direct pending queue lookup between the question lookup and the
next checkable list request. Require zero queueReads, positive replyMs, a saved
turn receipt, unchanged plan and job IDs and exit 0.
