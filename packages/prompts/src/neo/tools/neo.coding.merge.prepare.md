---
id: neo.coding.merge.prepare
---
Admit a linked coding PR for manual merge using persisted Review/Verify assignments, actual exact-head review, required CI, resolved findings and repository human sign-off. Mirrored plans require a closing reference to the todo issue or its parent. Owner-merged repositories receive a reminder. Re-reads the head, records gates and returns a SHA-pinned command for the caller to execute.

For visual changes, put a short change summary and a Verified line in the PR body. Embed Before and After images with descriptive alt text using same-repository GitHub blob URLs pinned to a full commit SHA. The daemon attaches them to the merge sign-off card for Preview.
