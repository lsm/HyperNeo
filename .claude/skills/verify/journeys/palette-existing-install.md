# Which colors an install starts with

A daemon records black & white when it first creates its database. A database
without that record belongs to someone already using HyperNeo, so their browser
stays Apricot until they pick another palette.

Build the web first, pick a free port, and run:

```bash
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chromium> \
  .claude/skills/verify/with-run.sh bash .claude/skills/verify/palette-install.sh 9311
```

It opens `/neo` in a fresh browser on a new database (black & white), removes the
record to stand for an older database and restarts. A fresh browser then opens
`/neo` (Apricot), picks Black & white in the drawer and reloads. Another fresh
browser opens `/settings` (Apricot).
