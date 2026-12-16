# First semantic work search

Use the [work search setup](work-search-reader-responsiveness.md) with
`0 native cold` after the fresh run directory. Check for one nonempty
worker statement returning 10,000 vector rows. The RPC must retain the
expected session, score and snippets and leave the database hashes unchanged.

Run [the large search fixture](work-search-sparse-families.md) with `cold`,
then `cold sparse` in a separate evidence directory. The first and repeat
searches run before any warmup. Compare timings and require equal result
hashes within each history, 20 exact matches per group and exit code 0.
