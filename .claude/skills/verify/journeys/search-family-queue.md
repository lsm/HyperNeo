# Check independent chat searches

Follow the isolated [work search setup](work-search-reader-responsiveness.md)
with `1200 native families` after the fresh run directory. During one
`work.find`, the synthetic message read waits 1,200 ms. Both Codex and Claude
must finish before that delay expires. The full reply still waits for all
matches. Check retained hashes and the independent health response.

Repeat with `0 native families` for natural latency and `1200 native recovery`
to hold all three readers, reject excess work and retry after release.
Compare [large search timings](work-search-sparse-families.md) and result
hashes before and after the change.
