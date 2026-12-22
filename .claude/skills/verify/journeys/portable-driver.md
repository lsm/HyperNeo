# Stage the portable desktop driver

Run the Portable desktop driver workflow on the PR head. Both native jobs must
pass. To reproduce on a release runner with the same build prerequisites, run
`bash packages/desktop/tests/portable-driver.sh <target>` with
`x86_64-pc-windows-msvc` or `x86_64-unknown-linux-gnu` under Bash.

Expect two PASS lines and exit 0 on each runner. A corrupt download must fail
before staging. The real build must include both notices and the Windows UIA
helper where applicable. The staged worker must answer a mismatched generation
over stdio with `invalid_initialization`. This exercises no desktop input.
