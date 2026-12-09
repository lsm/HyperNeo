# The macOS service is not slowed like a background job

macOS delays disk reads of a login service that sets no `ProcessType` whenever
something else keeps the disk busy. Run this after changing the service file
that `hyperneo service install` writes.

```bash
bun .claude/skills/verify/service-disk-priority.ts 20
```

The helper loads two temporary login services for the given number of seconds:
the installer's own service file, and the same file without `ProcessType`. Each
makes 20 small uncached reads per second. It removes both services and its files
when it ends, and never touches the installed service or a daemon.

It passes when the installed file gets a higher scheduling priority than the
default one. The read times show the effect only while the disk is busy: the
default service then reads in 10–20 ms and the installed one in under 1 ms. On a
quiet disk both are fast, so report the times as inconclusive.
