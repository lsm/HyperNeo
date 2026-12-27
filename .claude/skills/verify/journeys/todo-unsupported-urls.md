# Unsupported URLs during a todo check edit

Run the [mutation planning proof](neo-todo-mutation-planning.md) in verify mode.
The reader proposes an evidence check twice, first alone and then with two URLs.
Both patches must match. The second receipt must contain one warning listing
the URLs in input order. Check `unsupportedUrlsRecorded` and `noAnnouncements`
in the evidence and confirm that the public matter card stayed unchanged.
