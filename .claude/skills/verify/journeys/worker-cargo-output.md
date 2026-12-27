# Check Cargo worker output

Run the worker startup brief journey with a fresh evidence directory. Its opening
must direct the worker to put `CARGO_BUILD_BUILD_DIR` in the job build folder.
In a disposable project, set `[build] build-dir` to a separate synthetic folder.
Build a dependency-free Rust binary with `CARGO_TARGET_DIR` in the job build
folder and observe intermediates in the synthetic folder. Build again with
`CARGO_BUILD_BUILD_DIR` in the job build folder and confirm intermediates appear
there. Print the command exit codes and file counts. Delete only the disposable
project and build folders after the check.
