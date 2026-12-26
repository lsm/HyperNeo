# Front reply ownership

Run [fresh Front admission](neo-front-admission.md). For the ownership check,
repeat that setup in a disposable proof and keep the first request ID. Before
cleanup, submit a second distinct request through the same operation.

Use the isolated daemon's NeoPublicationRepository to append a Front reply to
the first ID with unownedReplyTo enabled. Give each publication a fresh ID.
Try a second reply with the same option and both IDs, open input first.
Require publication_superseded and a null owner for the second input.

Append an ordinary Neo reply to the same pair. Read back both input owners
and the conversation's publications. Front must still own the first input
and Neo must own the second. Only the first and final replies should appear.
