# Check approval policy reads

Run the [saved policy approval journey](coding-pr-approved.md) with a fresh
evidence directory. The fixture adds 20,000 synthetic repository preferences.
Record the four todo check durations and require zero direct policy scope
lookups during those checks. Confirm that only the configured bot on the
current head completes the todo and retires the linked question.
