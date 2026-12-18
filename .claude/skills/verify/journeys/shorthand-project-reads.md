# Shorthand project lookups

Run the [duplicate proposal check](matter-project-reads.md) with project-reads.
The last phase uses 300 open matters with shorthand references and 20,000
unrelated workspace aliases. Compare shortMs on the same fixture.

Expect one repository lookup and a duplicate refusal naming the first matter.
Adding a second repository makes the number ambiguous. The next request must
open a separate proposal. Expect exit 0.
