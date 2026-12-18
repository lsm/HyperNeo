# Search with and without indexed vectors

Use the isolated RPC setup from [work search](work-search-reader-responsiveness.md).
Run `bun .claude/skills/verify/work-search-reader.ts "$RUN" 0 native cold`.

Expect a semantic match against 10,020 indexed messages, then a keyword match
for the same session with a model that has no vectors. The second search must
skip embedding. Check zero `mainVectorChecks`, identical history hashes and
a first RPC under 250 ms.
