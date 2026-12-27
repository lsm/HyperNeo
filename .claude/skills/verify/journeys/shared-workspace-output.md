# Reclaim output from one of two jobs in the same workspace

Run the [worker output journey](worker-output-ownership.md) with synthetic data.
Read `sharedJobs` in `worker-output-ownership.json`.

The two opening messages must give four distinct directories. Reopening the
finished owner keeps both of its directories. Once it closes, an open object
file keeps builds while the sweep removes scratch. Closing the descriptor
allows the next sweep to remove builds. Both files belonging to the other
job must remain unchanged while its Desktop session stays open.
