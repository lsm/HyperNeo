# Remove an open question

Run the [paired browser journey](pr-merge-card-matter.md) with `--web`.
Both open cards offer Cancel card. Keep card leaves it open. Confirming retires
it without an answer or approval. A second removal fails.

The same run removes a two-option choice linked to a todo through human RPC.
Check that the todo stays live and its owner receives one notice that the
human declined to answer. The action is absent on a retired card.
