# Human input stays separate from worker progress

The [attention sweep journey](neo-attention-sweep.md) verifies that human intake preserves exact text without draining held progress. It also checks that a large round stores a bounded preview and preserves the complete content in a handoff.

The [previous procedure](https://github.com/lsm/HyperNeo/blob/de28f6bd16c3f3db74431d2eca6bfc6f71e22a64/.claude/skills/verify/journeys/neo-human-worker-batch.md) applies to revisions that still use timer and attachment batches. Run it from the linked revision.
