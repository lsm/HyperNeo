# Read external event deliveries

Run the [session events journey](session-events-space-off.md) with a fresh scratch evidence directory. The fixture adds 20,000 unrelated historical events before publishing a review.

Check that the session sees only the published review and can open it. Compare `deliveryMs` for listing and opening it together and require zero `mainJobReads` in the proof log.
