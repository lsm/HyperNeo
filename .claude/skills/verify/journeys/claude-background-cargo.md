# Cargo build directory in a Claude Code background shell

With Bun 1.5.0 on PATH, point `TMPDIR` at the job scratch directory and use
two fresh evidence directories outside scratch:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/todo" \
  .claude/skills/verify/claude-code-background.ts
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/unassigned" \
  .claude/skills/verify/claude-code-background.ts --unassigned
```

The isolated daemon starts a worker through `work.start`. The fake Claude
supervisor launches a shell with an environment populated from the session's
`--settings` JSON. Read `cargo-build-dir.txt` and check
`started.cargoBuildDirMatches` in `claude-code-background.json`. The shell must
see the todo build directory for the first run and the workspace build
directory for the second. Before the fix the shell prints an empty value.

For an attended check with a signed-in CLI, start a disposable Claude Code
worker through `work.start` in a trusted disposable folder. Ask it to run
`printenv CARGO_BUILD_BUILD_DIR` using Bash. Compare the Bash tool result to
the Build output path in the opening message plus `/cargo-build`. Stop and
archive only that worker.
