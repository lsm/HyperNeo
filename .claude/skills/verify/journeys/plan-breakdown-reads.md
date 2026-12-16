# Check eligibility before queuing a plan breakdown

Run the [design preview journey](plan-preview-revision.md) with 20,000 archived
sessions. After the plan switches from design to implementation, measure
breakdownMs between listing live jobs and requesting the queue write. The
first direct matter or todo read in this interval incurs a modeled 350 ms delay.

Require zero direct reads, one worker start for the current revision,
rejection of the old draft after a design change and exit 0.
