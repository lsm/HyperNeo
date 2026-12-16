# Retry an approved proposal with existing work

Run the [large proposal journey](matter-title-read.md). Repeat the existing
todo after approval. The response must contain the original todo exactly once
and the stored list must stay unchanged. Compare `recheckMs` on the same
fixture and require zero main-thread todo list reads.
